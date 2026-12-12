import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import { listInbox, runInbox, toInboxError, type InboxError, type InboxReport } from "../core/inbox-runner.js";
import { createLogger } from "../core/watch-runner.js";
import {
  CorruptInboxError,
  acquireInboxLock,
  inboxLogPath,
  loadInboxState,
  markDone,
  pendingItems,
  saveInboxState,
} from "../core/inbox-state.js";
import { EXIT, intOption, parseDuration, requireGroup, writeOut } from "./community-shared.js";

interface InboxCliOptions {
  group: string;
  json?: boolean;
  fetch: boolean;
  since?: string;
  messages: boolean;
  notifications: boolean;
  maxThreads?: string;
  maxRequests?: string;
}

function printHuman(report: InboxReport): void {
  const c = report.counts;
  console.log(
    `${report.groupName ?? report.group}: ${c.waiting} waiting (${c.byType.post} post, ${c.byType.comment} comment, ${c.byType.reply} reply, ${c.byType.dm} private message), ${c.new} new, ${c.mentions} mention(s)`
  );
  if (report.firstRun) console.log("First run: starting point taken. From now on, new things show up here.");
  if (report.error) console.log(`\n${report.error.code}: ${report.error.message}\n${report.error.hint}`);
  for (const [name, s] of Object.entries(report.sources)) {
    if (s.problem) console.log(`  ${name}: ${s.problem.kind} (${s.problem.detail})`);
  }
  if (c.deferredThreads) console.log(`  ${c.deferredThreads} conversation(s) with news left for the next run`);
  for (const item of report.items) {
    const flags = [item.mentionsMe ? "mention" : "", item.toMe ? "to me" : ""].filter(Boolean).join(", ");
    const where = item.context.post ? ` on "${item.context.post.title}"` : "";
    console.log(`\n[${item.id}] ${item.type}${flags ? ` (${flags})` : ""} by ${item.author.name}${where}  ${item.createdAt ?? ""}`);
    console.log(`  ${item.text.split("\n").join("\n  ")}`);
    console.log(`  ${item.url}`);
  }
}

export interface FetchInboxOptions {
  group: string;
  /** false: only list what is already waiting, without touching Skool */
  fetch?: boolean;
  sinceMs?: number;
  maxThreads?: number;
  budget?: number;
  messages?: boolean;
  notifications?: boolean;
}

/** One inbox run with the real client. Shared by the CLI and the MCP server. Read-only on Skool. */
export async function fetchInbox(client: SkoolClient, o: FetchInboxOptions): Promise<InboxReport> {
  if (o.fetch === false) return listInbox(o.group, new Date());
  return runInbox(
    {
      fetchPage: (url) => client.fetchPageData(url),
      apiGet: (path) => client.apiGet(path),
      checkSession: () => client.checkSessionStatus(),
      getSelfId: () => client.getSelfId(),
      now: () => new Date(),
      log: createLogger(inboxLogPath(o.group)),
    },
    {
      group: o.group,
      sinceMs: o.sinceMs,
      maxThreads: o.maxThreads,
      budget: o.budget,
      messages: o.messages,
      notifications: o.notifications,
    }
  );
}

/**
 * Everything new in the community since the last time, in one list. It
 * only reads from Skool; what it remembers stays on this machine. Items
 * stay in the list until they are marked with `skool inbox-done`.
 */
export const inboxCommand = new Command("inbox")
  .description("Everything new since last time: posts, comments, replies, mentions, private messages (read-only; stays until marked done)")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--json", "Output stable JSON")
  .option("--no-fetch", "Only list what is already waiting, without touching Skool")
  .option("--since <time>", "First run only: also hand over what was created in the last e.g. 24h or 3d")
  .option("--no-messages", "Do not read private messages")
  .option("--no-notifications", "Do not read notifications")
  .option("--max-threads <n>", "Most conversations read in one run (default 8)")
  .option("--max-requests <n>", "Most requests to Skool in one run (default 40)")
  .action(async (opts: InboxCliOptions) => {
    const group = requireGroup(opts.group);
    let sinceMs: number | undefined;
    let maxThreads: number | undefined;
    let budget: number | undefined;
    try {
      sinceMs = opts.since ? parseDuration(opts.since) : undefined;
      maxThreads = intOption(opts.maxThreads, "--max-threads", 0, 50);
      budget = intOption(opts.maxRequests, "--max-requests", 1, 200);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(EXIT.usage);
    }

    const client = new SkoolClient();
    let report: InboxReport;
    try {
      report = await fetchInbox(client, {
        group,
        fetch: opts.fetch,
        sinceMs,
        maxThreads,
        budget,
        messages: opts.messages,
        notifications: opts.notifications,
      });
    } finally {
      await client.close();
    }

    if (opts.json) await writeOut(JSON.stringify(report, null, 2));
    else printHuman(report);
    const bad = report.status === "failed" || report.status === "state_error" || report.status === "locked";
    process.exit(bad ? EXIT.readFailed : EXIT.ok);
  });

export interface InboxDoneDoc {
  schemaVersion: number;
  group: string;
  ok: boolean;
  error?: InboxError;
  marked?: string[];
  already?: string[];
  unknown?: string[];
  /** How many items are still waiting */
  waiting?: number;
}

/**
 * Mark items as handled. Local only: it never touches Skool. Shared by the
 * CLI and the MCP server.
 */
export function runInboxDone(group: string, ids: string[], all: boolean): { doc: InboxDoneDoc; human: string; code: number } {
  const base = { schemaVersion: 1, group };
  if (ids.length === 0 && !all) {
    const error = toInboxError("bad_request", "Give the ids to mark, or all");
    return { doc: { ...base, ok: false, error }, human: "Give the ids to mark, or --all.", code: EXIT.usage };
  }
  const release = acquireInboxLock(group);
  if (!release) {
    const error = toInboxError("locked", "Another inbox operation for this group is running");
    return { doc: { ...base, ok: false, error }, human: `${error.code}: ${error.message}`, code: EXIT.readFailed };
  }
  try {
    let state;
    try {
      state = loadInboxState(group);
    } catch (error) {
      if (!(error instanceof CorruptInboxError)) throw error;
      const e = toInboxError("state_error", error.message);
      return { doc: { ...base, ok: false, error: e }, human: `${e.code}: ${e.message}`, code: EXIT.readFailed };
    }
    if (!state) {
      return {
        doc: { ...base, ok: ids.length === 0, marked: [], already: [], unknown: ids, waiting: 0 },
        human: `No inbox for "${group}" yet. Run: skool inbox -g ${group}`,
        code: ids.length > 0 ? EXIT.usage : EXIT.ok,
      };
    }
    const targets = all ? pendingItems(state).map((i) => i.id) : ids;
    const result = markDone(state, targets, new Date());
    saveInboxState(state);
    const waiting = pendingItems(state).length;
    return {
      doc: { ...base, ok: result.unknown.length === 0, ...result, waiting },
      human:
        `Marked ${result.marked.length}, already done ${result.already.length}, unknown ${result.unknown.length}. Still waiting: ${waiting}.` +
        (result.unknown.length ? `\nUnknown ids: ${result.unknown.join(", ")}` : ""),
      code: result.unknown.length === 0 ? EXIT.ok : EXIT.usage,
    };
  } finally {
    release();
  }
}

/** Mark inbox items as handled. Local only: never touches Skool. */
export const inboxDoneCommand = new Command("inbox-done")
  .description("Mark inbox items as handled, by id (local only; they are not handed over again)")
  .argument("[ids...]", "Item ids, as given by `skool inbox` (e.g. comment:0f3c...)")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--all", "Mark everything that is waiting")
  .option("--json", "Output JSON")
  .action(async (ids: string[], opts: { group: string; all?: boolean; json?: boolean }) => {
    const group = requireGroup(opts.group);
    const { doc, human, code } = runInboxDone(group, ids, Boolean(opts.all));
    if (opts.json) await writeOut(JSON.stringify(doc, null, 2));
    else (code === EXIT.ok ? console.log : console.error)(human);
    process.exit(code);
  });
