import { readFileSync } from "node:fs";
import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import {
  CorruptInboxError,
  acquireInboxLock,
  inboxLogPath,
  loadInboxState,
  markDone,
  saveInboxState,
} from "../core/inbox-state.js";
import {
  buildReplyRequest,
  checkReplyText,
  confirmToken,
  publishedUrl,
  replyError,
  resolveReply,
  sendReply,
  type ReplyError,
  type ResolvedReply,
} from "../core/reply.js";
import { createLogger } from "../core/watch-runner.js";
import { EXIT, openTransport, requireGroup, writeOut } from "./community-shared.js";

export const REPLY_SCHEMA_VERSION = 1;

export interface ReplyCliOptions {
  group: string;
  item?: string;
  post?: string;
  to?: string;
  text?: string;
  file?: string;
  mentionAuthor?: boolean;
  dryRun?: boolean;
  allowDuplicate?: boolean;
  keep?: boolean;
  /** Send only if the request is exactly the one a dry run showed (its `confirm` value) */
  confirm?: string;
  json?: boolean;
}

export interface ReplyOutcome {
  schemaVersion: number;
  ok: boolean;
  group: string;
  /** true: nothing was sent, this is what WOULD be sent */
  dryRun: boolean;
  /** true only when Skool accepted the comment */
  sent: boolean;
  error: ReplyError | null;
  /** Where it goes */
  target: (Omit<ResolvedReply, "target"> & { postId: string; parentId: string }) | null;
  /** The exact request (the session cookie travels in a header and is never shown) */
  request: { method: string; url: string; body: Record<string, unknown> } | null;
  /** Fingerprint of `request`. Pass it back with --confirm to publish exactly this and nothing else */
  confirm: string | null;
  /** After sending: the new comment */
  comment: { id: string | null; url: string } | null;
  /** The inbox item marked as handled, if any */
  markedDone: string | null;
}

/**
 * Everything `skool reply` does, without printing or exiting, so the CLI
 * and the MCP server share it. With `dryRun` it never writes to Skool.
 */
export async function runReply(client: SkoolClient, opts: ReplyCliOptions): Promise<ReplyOutcome> {
  const group = opts.group;
  const outcome: ReplyOutcome = {
    schemaVersion: REPLY_SCHEMA_VERSION,
    ok: false,
    group,
    dryRun: Boolean(opts.dryRun),
    sent: false,
    error: null,
    target: null,
    request: null,
    confirm: null,
    comment: null,
    markedDone: null,
  };
  // `outcome` is filled in as the run advances: read it at the time of the failure
  const stop = (error: ReplyError): ReplyOutcome => ({ ...outcome, error });

  let text: string;
  if (opts.file !== undefined) {
    try {
      text = readFileSync(opts.file, "utf-8").replace(/\s+$/, "");
    } catch (error) {
      return stop(replyError("empty_text", `Could not read ${opts.file}: ${(error as Error).message}`));
    }
  } else {
    text = opts.text ?? "";
  }
  if (Boolean(opts.item) === Boolean(opts.post)) {
    return stop(replyError("bad_target", "Give exactly one of --item or --post"));
  }
  if (opts.to && !opts.post) return stop(replyError("bad_target", "--to goes with --post"));
  const bad = checkReplyText(text);
  if (bad) return stop(bad);

  const { transport } = openTransport(client, { budget: 12 });
  const found = await resolveReply(transport, group, { item: opts.item, post: opts.post, to: opts.to });
  if (!found.ok) return stop(found.error);
  const { resolved } = found;
  if (opts.mentionAuthor && resolved.mention && !text.includes(resolved.mention)) {
    text = `${resolved.mention} ${text}`;
  }

  const request = buildReplyRequest(resolved.target, text);
  const { target, ...rest } = resolved;
  outcome.target = { ...rest, postId: target.postId, parentId: target.parentId };
  outcome.request = { method: request.method, url: request.url, body: request.body };
  outcome.confirm = confirmToken(request);

  if (opts.dryRun) return { ...outcome, ok: true };
  if (opts.confirm !== undefined && opts.confirm !== outcome.confirm) {
    return { ...outcome, error: replyError("confirm_mismatch", "The request is not the one that was previewed") };
  }

  const log = createLogger(inboxLogPath(group));
  const result = await sendReply(
    { apiPost: (path, body) => client.apiPost(path, body), now: () => new Date() },
    group,
    resolved.target,
    text,
    { allowDuplicate: opts.allowDuplicate }
  );
  if (!result.ok) {
    log(`reply: NOT sent (${result.error.code}), ${resolved.kind}, ${Array.from(text).length} chars`);
    return stop(result.error);
  }
  log(`reply: sent, ${resolved.kind}, ${Array.from(text).length} chars`);
  outcome.ok = true;
  outcome.sent = true;
  outcome.comment = { id: result.commentId, url: publishedUrl(group, resolved.post.url, result.commentId) };

  // The item it answered is handled now
  if (resolved.itemId && !opts.keep) {
    const release = acquireInboxLock(group);
    if (release) {
      try {
        const state = loadInboxState(group);
        if (state) {
          const done = markDone(state, [resolved.itemId], new Date());
          saveInboxState(state);
          if (done.marked.length > 0) outcome.markedDone = resolved.itemId;
        }
      } catch (error) {
        if (!(error instanceof CorruptInboxError)) throw error;
      } finally {
        release();
      }
    }
  }
  return outcome;
}

function printHuman(o: ReplyOutcome): void {
  if (o.error) {
    console.error(`${o.error.code}: ${o.error.message}\n${o.error.hint}`);
    return;
  }
  const t = o.target;
  if (t) {
    console.log(`${t.kind === "reply" ? "Reply to a comment" : "Comment"} on "${t.post.title}"`);
    console.log(`  ${t.url}`);
    if (t.inReplyTo) console.log(`  answering ${t.inReplyTo.author.name}: ${t.inReplyTo.text.split("\n")[0].slice(0, 120)}`);
  }
  if (o.dryRun) {
    console.log("\nDRY RUN: nothing was sent. This is exactly what would be sent:\n");
    console.log(`${o.request?.method} ${o.request?.url}`);
    console.log(JSON.stringify(o.request?.body, null, 2));
    console.log(`\nTo publish exactly this: repeat the command without --dry-run and add --confirm ${o.confirm}`);
  } else if (o.sent) {
    console.log(`\nPublished: ${o.comment?.url}`);
    if (o.markedDone) console.log(`Inbox item marked as handled: ${o.markedDone}`);
  }
}

/**
 * Comment on a post, or reply to a comment. This is the only inbox command
 * that writes to Skool, and it writes exactly one comment per call.
 */
export const replyCommand = new Command("reply")
  .description("Comment on a post or reply to a comment (WRITES to Skool; use --dry-run to see exactly what would be sent)")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--item <id>", "Answer an inbox item (id from `skool inbox`)")
  .option("--post <ref>", "Answer on a post: its link, slug or id")
  .option("--to <commentId>", "With --post: reply to this comment instead of commenting on the post")
  .option("--text <text>", "The text to publish")
  .option("--file <path>", "Read the text from a file")
  .option("--mention-author", "Start the text by mentioning the person answered (when answering a reply)")
  .option("--dry-run", "Send nothing: show exactly what would be sent")
  .option("--allow-duplicate", "Send even if this exact text was already sent to the same place")
  .option("--keep", "With --item: do not mark the item as handled after sending")
  .option("--confirm <token>", "Send only if the request is exactly the one a --dry-run showed (its `confirm` value)")
  .option("--json", "Output stable JSON")
  .action(async (opts: ReplyCliOptions) => {
    opts.group = requireGroup(opts.group);
    const client = new SkoolClient();
    let outcome: ReplyOutcome;
    try {
      outcome = await runReply(client, opts);
    } finally {
      await client.close();
    }
    if (opts.json) await writeOut(JSON.stringify(outcome, null, 2));
    else printHuman(outcome);
    if (outcome.ok) process.exit(EXIT.ok);
    const usage = ["empty_text", "too_long", "bad_target", "item_not_found", "not_supported", "target_not_found", "confirm_mismatch"];
    process.exit(outcome.error && usage.includes(outcome.error.code) ? EXIT.usage : EXIT.notSent);
  });
