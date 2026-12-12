import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import { toInboxError, type InboxError } from "../core/inbox-runner.js";
import { parsePostRef, readableText, type Person } from "../core/skool-threads.js";
import { findPostById, readThread, type CommunityProblem } from "../core/thread-reader.js";
import { EXIT, openTransport, requireGroup, writeOut } from "./community-shared.js";

export const THREAD_SCHEMA_VERSION = 1;

export interface ThreadDocOk {
  schemaVersion: number;
  ok: true;
  group: string;
  groupName: string | null;
  /** false: some comments could not be read; `problem` says why */
  complete: boolean;
  declaredComments: number | null;
  readComments: number;
  problem: CommunityProblem | null;
  requests: number;
  post: { id: string; title: string; text: string; author: Person; createdAt: string | null; url: string };
  comments: Array<{
    id: string;
    depth: 1 | 2;
    parentId: string;
    topLevelId: string;
    author: Person;
    text: string;
    mentions: Array<{ id: string; name: string }>;
    createdAt: string | null;
    url: string;
  }>;
}

export interface ThreadDocFail {
  schemaVersion: number;
  ok: false;
  group: string;
  error: InboxError;
}

export type ThreadDoc = ThreadDocOk | ThreadDocFail;

/**
 * Read one whole conversation. Shared by the CLI and the MCP server.
 * Read-only: page and API GETs, one at a time.
 */
export async function runThread(client: SkoolClient, group: string, post: string): Promise<ThreadDoc> {
  const { transport, pacer } = openTransport(client);
  const fail = (code: InboxError["code"], message: string): ThreadDocFail => ({
    schemaVersion: THREAD_SCHEMA_VERSION,
    ok: false,
    group,
    error: toInboxError(code, message),
  });

  const ref = parsePostRef(post);
  if (ref.group && ref.group !== group) return fail("not_found", `That link belongs to "${ref.group}", not to "${group}"`);
  let slug = ref.slug;
  if (!slug && ref.id) {
    const found = await findPostById(transport, group, ref.id);
    if (!found.ok) return fail(found.problem.kind, found.problem.detail);
    slug = found.post.slug;
  }
  if (!slug) return fail("not_found", `Could not understand the post reference "${post}"`);

  const read = await readThread(transport, group, slug);
  if (!read.ok) return fail(read.problem.kind, read.problem.detail);

  const { post: p, comments } = read.thread;
  return {
    schemaVersion: THREAD_SCHEMA_VERSION,
    ok: true,
    group,
    groupName: read.groupName,
    complete: read.complete,
    declaredComments: read.declaredComments,
    readComments: comments.length,
    problem: read.problem,
    requests: pacer.used,
    post: { id: p.id, title: p.title, text: readableText(p.text), author: p.author, createdAt: p.createdAt, url: p.url },
    comments: comments.map((c) => ({
      id: c.id,
      depth: c.depth,
      parentId: c.parentId,
      topLevelId: c.topLevelId,
      author: c.author,
      text: readableText(c.text),
      mentions: c.mentions,
      createdAt: c.createdAt,
      url: c.url,
    })),
  };
}

/**
 * A whole conversation: the post, every comment and every reply, in
 * reading order. Read-only.
 */
export const threadCommand = new Command("thread")
  .description("Read a whole conversation: a post with all its comments and replies, in order (read-only)")
  .argument("<post>", "The post: its link, its slug (last part of the link) or its id")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--json", "Output stable JSON")
  .action(async (post: string, opts: { group: string; json?: boolean }) => {
    const group = requireGroup(opts.group);
    const client = new SkoolClient();
    let doc: ThreadDoc;
    try {
      doc = await runThread(client, group, post);
    } finally {
      await client.close();
    }
    if (opts.json) {
      await writeOut(JSON.stringify(doc, null, 2));
    } else if (!doc.ok) {
      console.error(`${doc.error.code}: ${doc.error.message}\n${doc.error.hint}`);
    } else {
      const p = doc.post;
      console.log(`${p.title}\n${p.author.name}  ${p.createdAt ?? ""}\n${p.url}\n\n${p.text}\n`);
      console.log(`--- ${doc.readComments} comment(s)${doc.complete ? "" : `  (INCOMPLETE: ${doc.problem?.detail})`} ---`);
      for (const c of doc.comments) {
        const pad = c.depth === 2 ? "      " : "  ";
        console.log(`\n${pad}${c.author.name}  ${c.createdAt ?? ""}  [${c.id}]`);
        console.log(c.text.split("\n").map((l) => `${pad}${l}`).join("\n"));
      }
    }
    if (doc.ok) process.exit(EXIT.ok);
    process.exit(doc.error.code === "not_found" ? EXIT.usage : EXIT.readFailed);
  });
