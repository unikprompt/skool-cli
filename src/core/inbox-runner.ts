/**
 * The inbox: everything new in a community since the last time, in one
 * list. New posts, new comments on any post, replies and mentions to the
 * account owner, and new private messages.
 *
 * A run only reads from Skool (GET requests, one at a time, a bounded
 * number per run) and only writes to its own memory file on this machine.
 * Items stay in the inbox until they are marked as handled, so a restart
 * loses nothing and nothing is handed over twice.
 */

import type { ApiGetter } from "./api-fetch.js";
import { SKOOL_BASE_URL } from "./config.js";
import type { SessionChecker } from "./group-reader.js";
import {
  CorruptInboxError,
  acquireInboxLock,
  loadInboxState,
  newInboxState,
  newSourceHealth,
  pendingItems,
  saveInboxState,
  type InboxItem,
  type InboxItemType,
  type InboxSource,
  type InboxState,
  type TrackedPost,
} from "./inbox-state.js";
import type { PageFetcher } from "./page-fetch.js";
import { DEFAULT_BUDGET, DEFAULT_MIN_GAP_MS, Pacer } from "./pacer.js";
import {
  mentionSyntax,
  parsePerson,
  readableText,
  rec,
  toIso,
  type Person,
  type Thread,
  type ThreadPost,
} from "./skool-threads.js";
import {
  apiProblem,
  pacedTransport,
  readFeedPage,
  readThread,
  type CommunityProblem,
  type CommunityProblemKind,
  type CommunityTransport,
} from "./thread-reader.js";

export const INBOX_SCHEMA_VERSION = 1;

/** Nothing older than this is ever treated as new, whatever the memory says */
const MAX_ITEM_AGE_MS = 60 * 86_400_000;
/** How long handled ids and seen notifications are remembered (longer than MAX_ITEM_AGE_MS) */
const REMEMBER_MS = 90 * 86_400_000;
/** A thread that keeps coming back incomplete is retried this many runs, then left */
const MAX_THREAD_ATTEMPTS = 3;

export interface InboxDeps {
  fetchPage: PageFetcher;
  apiGet: ApiGetter;
  checkSession?: SessionChecker;
  /** The account's user id, read from the saved session without any network */
  getSelfId: () => string | null;
  now: () => Date;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface InboxOptions {
  group: string;
  /** false: only list what is already waiting, without touching Skool */
  fetch?: boolean;
  /** First run only: also hand over what was created in the last N milliseconds */
  sinceMs?: number;
  /** Most conversations read in one run; the rest wait for the next run */
  maxThreads?: number;
  maxFeedPages?: number;
  /** Most private conversations read in one run */
  maxChannels?: number;
  /** Read private messages */
  messages?: boolean;
  /** Read notifications (finds mentions and replies in old threads) */
  notifications?: boolean;
  /** Minimum pause between requests (ms) */
  minGapMs?: number;
  /** Most requests in one run */
  budget?: number;
}

export type InboxStatus = "ok" | "degraded" | "failed" | "locked" | "state_error" | "not_fetched";

export interface InboxError {
  /** Stable code: session_expired, structure_changed, blocked, ... */
  code: CommunityProblemKind | "locked" | "state_error" | "bad_request";
  message: string;
  /** What to do about it */
  hint: string;
}

export interface SourceReport {
  /** Read without problems in this run */
  ok: boolean;
  /** Not read in this run (switched off, or an earlier source failed) */
  skipped: boolean;
  problem: CommunityProblem | null;
}

export interface InboxReport {
  schemaVersion: number;
  group: string;
  groupName: string | null;
  generatedAt: string;
  status: InboxStatus;
  /** Set when status is failed, locked or state_error */
  error: InboxError | null;
  /** This run took the starting point: nothing older is in the inbox */
  firstRun: boolean;
  counts: {
    /** Items waiting to be handled (all of `items`) */
    waiting: number;
    /** Of those, found in this run */
    new: number;
    byType: Record<InboxItemType, number>;
    mentions: number;
    /** Conversations with news that this run did not get to (they are read next run) */
    deferredThreads: number;
    /** Conversations read only in part */
    partialThreads: number;
  };
  sources: Record<InboxSource, SourceReport>;
  /** Requests made to Skool in this run */
  requests: number;
  lastOkAt: string | null;
  items: InboxItem[];
}

const HINTS: Record<InboxError["code"], string> = {
  no_session: "There is no saved Skool session on this machine. The owner must run `skool login` in a terminal.",
  session_expired: "The Skool session expired. The owner must run `skool login` in a terminal. Do not retry until then.",
  no_access:
    "The saved session is of an account that cannot see this group (or the group name is wrong). The owner must sign in with the account that owns the group: `skool login --force` in a terminal. Do not retry until then.",
  blocked: "Skool's firewall refused the request. Wait at least 15 minutes before trying again; do not retry in a loop.",
  rate_limited: "Skool said there were too many requests. Wait at least 15 minutes before trying again.",
  not_found: "That post or page does not exist or is not visible. Check the link or id.",
  network: "The network failed. Try again on the next scheduled run.",
  http_error: "Skool answered with an error. Try again on the next scheduled run.",
  structure_changed: "Skool answered in a shape this program does not know. Run `skool inbox-doctor` and report its output; do not guess the content.",
  budget_exhausted: "This run reached its request limit. Nothing is lost: run again later and the rest is read.",
  partial: "Only part could be read. Use what is there and say that it may be incomplete.",
  locked: "Another inbox operation for this group is running. Try again in a minute.",
  bad_request: "The call is missing something or has a wrong value. Fix the call; do not retry it unchanged.",
  state_error: "The inbox memory file is damaged. The owner must look at it; see docs/GUIA-BANDEJA.md.",
};

export function toInboxError(code: InboxError["code"], message: string): InboxError {
  return { code, message, hint: HINTS[code] };
}

const TEXT_LIMIT = 4000;
const CONTEXT_TEXT_LIMIT = 1200;
const THREAD_CONTEXT = 10;
const DM_CONTEXT = 6;
const FIRST_MESSAGE_CURSOR = "00000000000000000000000000000001";
const MESSAGE_BATCH = 30;
const MAX_MESSAGE_BATCHES = 4;

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

function show(text: string, max = TEXT_LIMIT): string {
  return clip(readableText(text), max);
}

// ------------------------------------------------------------------
// Pure: turning what was read into inbox items
// ------------------------------------------------------------------

export interface ItemContext {
  group: string;
  selfId: string | null;
  /** Whether something with this item id and creation time counts as new */
  isNew: (itemId: string, createdAt: string | null) => boolean;
  now: Date;
}

function postContext(post: ThreadPost): NonNullable<InboxItem["context"]["post"]> {
  return { id: post.id, title: post.title, url: post.url, author: post.author, text: show(post.text, CONTEXT_TEXT_LIMIT) };
}

/** A new post, as an inbox item. */
export function itemFromPost(post: ThreadPost, ctx: ItemContext): InboxItem | null {
  const id = `post:${post.id}`;
  if (post.author.id && post.author.id === ctx.selfId) return null;
  if (!ctx.isNew(id, post.createdAt)) return null;
  return {
    id,
    type: "post",
    mentionsMe: ctx.selfId !== null && post.text.includes(`obj://user/${ctx.selfId}`),
    toMe: false,
    author: post.author,
    text: show(post.text),
    url: post.url,
    createdAt: post.createdAt,
    firstSeenAt: ctx.now.toISOString(),
    context: { post: postContext(post) },
    replyTo: { postId: post.id, parentId: post.id, mention: null },
  };
}

/** The new comments and replies of a conversation, as inbox items, oldest first. */
export function itemsFromThread(thread: Thread, ctx: ItemContext): InboxItem[] {
  const { post, comments } = thread;
  const byId = new Map(comments.map((c) => [c.id, c]));
  const items: InboxItem[] = [];
  comments.forEach((c, index) => {
    const id = `comment:${c.id}`;
    if (c.author.id && c.author.id === ctx.selfId) return;
    if (!ctx.isNew(id, c.createdAt)) return;
    const top = byId.get(c.topLevelId);
    const parent = c.depth === 2 ? (byId.get(c.parentId) ?? top ?? null) : null;
    const earlier = comments
      .slice(0, index)
      .filter((o) => o.topLevelId === c.topLevelId)
      .slice(-THREAD_CONTEXT)
      .map((o) => ({ id: o.id, author: o.author, text: show(o.text, CONTEXT_TEXT_LIMIT), createdAt: o.createdAt }));
    const mine = (personId: string | undefined) => Boolean(personId) && personId === ctx.selfId;
    items.push({
      id,
      type: c.depth === 1 ? "comment" : "reply",
      mentionsMe: c.mentions.some((m) => m.id === ctx.selfId),
      toMe: c.depth === 1 ? mine(post.author.id) : mine(parent?.author.id) || mine(top?.author.id),
      author: c.author,
      text: show(c.text),
      url: c.url,
      createdAt: c.createdAt,
      firstSeenAt: ctx.now.toISOString(),
      context: {
        post: postContext(post),
        parent: parent ? { id: parent.id, author: parent.author, text: show(parent.text, CONTEXT_TEXT_LIMIT) } : null,
        thread: earlier,
      },
      // Skool has two levels: an answer always hangs from the first-level comment.
      // Answering a reply, the web app mentions its author; `mention` is that text.
      replyTo: {
        postId: post.id,
        parentId: c.topLevelId,
        mention: c.depth === 2 && c.author.id ? mentionSyntax(c.author) : null,
      },
    });
  });
  return items;
}

export interface ChatMessageLite {
  id: string;
  fromId: string;
  text: string;
  createdAt: string | null;
}

export function parseChatMessages(data: Record<string, unknown>): ChatMessageLite[] | null {
  const raw = data.messages;
  if (!Array.isArray(raw)) return null;
  const out: ChatMessageLite[] = [];
  for (const m of raw) {
    const r = rec(m);
    const meta = rec(r.metadata);
    const id = typeof r.id === "string" ? r.id : "";
    if (!id) continue;
    out.push({
      id,
      fromId: String(meta.src ?? r.user_id ?? r.userId ?? ""),
      text: String(meta.content ?? ""),
      createdAt: toIso(r.created_at ?? r.createdAt),
    });
  }
  return out.sort((a, b) => ((a.createdAt ?? "") < (b.createdAt ?? "") ? -1 : (a.createdAt ?? "") > (b.createdAt ?? "") ? 1 : 0));
}

/** The new private messages of one conversation, as inbox items. */
export function itemsFromChat(
  channelId: string,
  other: Person,
  messages: ChatMessageLite[],
  ctx: ItemContext
): InboxItem[] {
  const items: InboxItem[] = [];
  messages.forEach((m, index) => {
    const id = `dm:${m.id}`;
    if (!m.fromId || m.fromId === ctx.selfId) return;
    if (!ctx.isNew(id, m.createdAt)) return;
    items.push({
      id,
      type: "dm",
      mentionsMe: false,
      toMe: true,
      author: other.id === m.fromId || !other.id ? { ...other, id: other.id || m.fromId } : { id: m.fromId, name: "", handle: "" },
      text: show(m.text),
      url: `${SKOOL_BASE_URL}/chat?ch=${channelId}`,
      createdAt: m.createdAt,
      firstSeenAt: ctx.now.toISOString(),
      context: {
        conversation: {
          channelId,
          with: other,
          previous: messages.slice(Math.max(0, index - DM_CONTEXT), index).map((p) => ({
            id: p.id,
            fromMe: p.fromId === ctx.selfId,
            text: show(p.text, CONTEXT_TEXT_LIMIT),
            createdAt: p.createdAt,
          })),
        },
      },
      replyTo: null,
    });
  });
  return items;
}

export type ChannelList =
  | { kind: "list"; channels: unknown[] }
  /** No list at all: what Skool sends to an account that has no private conversations */
  | { kind: "none" }
  /** Not the list this program knows (another type, or a list under another name) */
  | { kind: "unknown"; detail: string };

/**
 * The private conversations in Skool's answer.
 *
 * Seen on the real site: an account without conversations gets an answer
 * with no `channels` list. That is an empty inbox, not a changed API. It
 * is only called unknown when there is a sign of a change: `channels` has
 * another type, or the answer carries a non-empty list under another name.
 */
export function parseChannelList(data: Record<string, unknown>): ChannelList {
  const raw = data.channels;
  if (Array.isArray(raw)) return { kind: "list", channels: raw };
  if (raw !== undefined && raw !== null) {
    return { kind: "unknown", detail: `The conversations answer has "channels" as ${typeof raw}, not as a list` };
  }
  const other = Object.entries(data).find(([, v]) => Array.isArray(v) && v.length > 0);
  if (other) {
    return { kind: "unknown", detail: `The conversations answer has no "channels" list, but a list called "${other[0]}"` };
  }
  return { kind: "none" };
}

/** The top-level shape of an API answer: key names and value types, never values */
export function describeAnswer(data: Record<string, unknown>): string {
  const parts = Object.entries(data).map(([k, v]) => {
    const type = v === null ? "null" : Array.isArray(v) ? `list(${v.length})` : typeof v;
    return `${k}: ${type}`;
  });
  return parts.length > 0 ? `{ ${parts.join(", ")} }` : "{ } (an empty object)";
}

export interface NotificationLite {
  id: string;
  action: string;
  createdAt: string | null;
  /** Relative link to what it is about */
  link: string;
}

export function parseNotifications(data: Record<string, unknown>): NotificationLite[] | null {
  const raw = data.messages ?? data.notifications;
  if (!Array.isArray(raw)) return null;
  const out: NotificationLite[] = [];
  for (const m of raw) {
    const r = rec(m);
    const meta = rec(r.metadata);
    let payload: Record<string, unknown> = {};
    if (typeof meta.data === "string") {
      try {
        payload = rec(JSON.parse(meta.data));
      } catch {
        // Unreadable payload: the notification still counts, without a link
      }
    } else {
      payload = rec(meta.data);
    }
    const id = typeof r.id === "string" ? r.id : "";
    if (!id) continue;
    out.push({
      id,
      action: String(r.action ?? ""),
      createdAt: toIso(r.created_at ?? r.createdAt),
      link: String(payload.link_as ?? payload.link ?? r.link ?? ""),
    });
  }
  return out;
}

/** The post a notification link points at, if it is in this group: "/group/slug?p=..." */
export function slugFromLink(link: string, group: string): string | null {
  try {
    const u = new URL(link, SKOOL_BASE_URL);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 2 && parts[0] === group && parts[1] !== "-") return parts[1];
  } catch {
    // Not a link
  }
  return null;
}

// ------------------------------------------------------------------
// The run
// ------------------------------------------------------------------

function later(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function emptyReport(group: string, now: Date, status: InboxStatus, error: InboxError | null): InboxReport {
  const skipped: SourceReport = { ok: false, skipped: true, problem: null };
  return {
    schemaVersion: INBOX_SCHEMA_VERSION,
    group,
    groupName: null,
    generatedAt: now.toISOString(),
    status,
    error,
    firstRun: false,
    counts: {
      waiting: 0,
      new: 0,
      byType: { post: 0, comment: 0, reply: 0, dm: 0 },
      mentions: 0,
      deferredThreads: 0,
      partialThreads: 0,
    },
    sources: { feed: { ...skipped }, threads: { ...skipped }, notifications: { ...skipped }, messages: { ...skipped } },
    requests: 0,
    lastOkAt: null,
    items: [],
  };
}

function fillFromState(report: InboxReport, state: InboxState): InboxReport {
  const items = pendingItems(state);
  report.groupName = state.groupName;
  report.lastOkAt = state.lastOkAt;
  report.items = items;
  report.counts.waiting = items.length;
  report.counts.byType = { post: 0, comment: 0, reply: 0, dm: 0 };
  for (const item of items) report.counts.byType[item.type] += 1;
  report.counts.mentions = items.filter((i) => i.mentionsMe).length;
  return report;
}

/** Problems after which reading on makes no sense in this run */
const STOPS_THE_RUN: CommunityProblemKind[] = ["no_session", "session_expired", "blocked", "rate_limited", "network", "budget_exhausted"];

/** What is waiting in the inbox, from local memory only. Never touches Skool. */
export function listInbox(group: string, now: Date): InboxReport {
  let state: InboxState | null;
  try {
    state = loadInboxState(group);
  } catch (error) {
    if (error instanceof CorruptInboxError) {
      return emptyReport(group, now, "state_error", toInboxError("state_error", error.message));
    }
    throw error;
  }
  const report = emptyReport(group, now, "not_fetched", null);
  return state ? fillFromState(report, state) : report;
}

/** One inbox run: look at what is new, remember it, and return everything that is waiting. */
export async function runInbox(deps: InboxDeps, options: InboxOptions): Promise<InboxReport> {
  const { group } = options;
  const now = deps.now();
  if (options.fetch === false) return listInbox(group, now);

  const log = deps.log ?? (() => {});
  const release = acquireInboxLock(group, now);
  if (!release) {
    return emptyReport(group, now, "locked", toInboxError("locked", "Another inbox operation for this group is running"));
  }

  try {
    let state: InboxState;
    try {
      state = loadInboxState(group) ?? newInboxState(group);
    } catch (error) {
      if (error instanceof CorruptInboxError) {
        return emptyReport(group, now, "state_error", toInboxError("state_error", error.message));
      }
      throw error;
    }

    const report = emptyReport(group, now, "ok", null);
    const nowIso = now.toISOString();
    const firstRun = state.baselinedAt === null;
    report.firstRun = firstRun;

    const pacer = new Pacer({
      minGapMs: options.minGapMs ?? DEFAULT_MIN_GAP_MS,
      budget: options.budget ?? DEFAULT_BUDGET,
      sleep: deps.sleep,
    });
    const t: CommunityTransport = pacedTransport(deps, pacer);

    const mark = (source: InboxSource, problem: CommunityProblem | null) => {
      report.sources[source] = { ok: problem === null, skipped: false, problem };
      const h = state.health[source] ?? newSourceHealth();
      if (problem) {
        h.consecutiveFailures += 1;
        h.problem = { ...problem, at: nowIso };
      } else {
        h.consecutiveFailures = 0;
        h.problem = null;
        h.lastOkAt = nowIso;
      }
      state.health[source] = h;
    };
    const finish = (fatal: CommunityProblem | null): InboxReport => {
      state.lastRunAt = nowIso;
      const problems = Object.values(report.sources).filter((s) => s.problem);
      if (fatal) {
        report.status = "failed";
        report.error = toInboxError(fatal.kind, fatal.detail);
      } else if (problems.length > 0 || report.counts.deferredThreads > 0 || report.counts.partialThreads > 0) {
        report.status = "degraded";
      } else {
        report.status = "ok";
        state.lastOkAt = nowIso;
      }
      // Forget what is too old to matter
      const cutoff = new Date(now.getTime() - REMEMBER_MS).toISOString();
      for (const [id, at] of Object.entries(state.done)) if (at < cutoff) delete state.done[id];
      for (const [id, at] of Object.entries(state.notifications)) if (at < cutoff) delete state.notifications[id];
      saveInboxState(state);
      report.requests = pacer.used;
      const added = report.counts.new;
      const deferred = report.counts.deferredThreads;
      const partial = report.counts.partialThreads;
      fillFromState(report, state);
      report.counts.new = added;
      report.counts.deferredThreads = deferred;
      report.counts.partialThreads = partial;
      log(
        `${report.status}: waiting ${report.counts.waiting}, new ${added}, requests ${pacer.used}` +
          (deferred ? `, deferred threads ${deferred}` : "") +
          (report.error ? `, error ${report.error.code}` : "") +
          problems.map((s) => `, ${s.problem?.kind}`).join("")
      );
      return report;
    };

    // Who am I: needed to leave the owner's own posts and comments out
    let selfId = deps.getSelfId();
    if (!selfId) {
      const self = await t.api("/self");
      if (!self.ok) {
        mark("feed", apiProblem(self));
        return finish(apiProblem(self));
      }
      selfId = typeof self.data.id === "string" && self.data.id ? self.data.id : null;
      if (!selfId) {
        const problem: CommunityProblem = { kind: "structure_changed", detail: "Could not tell which account the session belongs to" };
        mark("feed", problem);
        return finish(problem);
      }
    }
    state.selfId = selfId;

    // Starting point. On the first run nothing older than `since` is an item.
    const baselineSince = firstRun ? new Date(now.getTime() - Math.max(0, options.sinceMs ?? 0)).toISOString() : null;
    const storedSince = state.since ?? baselineSince ?? nowIso;
    const ageLimit = new Date(now.getTime() - MAX_ITEM_AGE_MS).toISOString();
    const since = storedSince > ageLimit ? storedSince : ageLimit;

    const ctx: ItemContext = {
      group,
      selfId,
      now,
      isNew: (itemId, createdAt) => {
        if (state.items[itemId] || state.done[itemId]) return false;
        // No date: cannot be told from old content, so it is never guessed to be new
        return createdAt !== null && createdAt > since;
      },
    };
    const add = (items: (InboxItem | null)[]) => {
      for (const item of items) {
        if (!item || state.items[item.id] || state.done[item.id]) continue;
        state.items[item.id] = item;
        report.counts.new += 1;
      }
    };

    // ---- 1. The feed: new posts, and which posts have new comments -------------
    const feedSeen = new Map<string, ThreadPost>();
    let feedProblem: CommunityProblem | null = null;
    // Posts that show neither a comment count nor a last-comment time. Skool
    // does that for a post without comments, so on its own it means "zero".
    const silentPosts: ThreadPost[] = [];
    // Until the feed has shown those fields once, it is not proven that this
    // program reads them where Skool puts them: look at posts in other ways too.
    const fieldsProven = () => Boolean(state.feedCommentFieldsSeenAt);
    const maxPages = Math.max(1, options.maxFeedPages ?? 3);
    for (let page = 1; page <= maxPages; page++) {
      const feed = await readFeedPage(t, group, page);
      if (!feed.ok) {
        // A later page failing does not undo what page 1 gave
        if (page === 1 || STOPS_THE_RUN.includes(feed.problem.kind)) feedProblem = feed.problem;
        break;
      }
      state.groupId = feed.groupId ?? state.groupId;
      state.groupName = feed.groupName ?? state.groupName;
      const fresh = feed.posts.filter((p) => !feedSeen.has(p.id));
      if (fresh.length === 0) break;
      let sawQuietPost = false;
      for (const post of fresh) {
        feedSeen.set(post.id, post);
        const silent = post.commentCount === null && post.lastCommentAt === null;
        if (silent) silentPosts.push(post);
        else if (!state.feedCommentFieldsSeenAt && ((post.commentCount ?? 0) > 0 || post.lastCommentAt !== null)) {
          state.feedCommentFieldsSeenAt = nowIso;
        }
        const known = state.posts[post.id];
        let news = false;
        if (!known) {
          const item = itemFromPost(post, ctx);
          if (item) news = true;
          add([item]);
          const recent = post.createdAt !== null && post.createdAt > since;
          const dirty =
            post.lastCommentAt !== null
              ? post.lastCommentAt > since
              : recent &&
                ((post.commentCount ?? 0) > 0 ||
                  // Says nothing about comments, and it is not proven yet that
                  // silence means zero: read it once to be sure
                  (silent && !fieldsProven()));
          if (dirty) news = true;
          state.posts[post.id] = {
            slug: post.slug,
            title: post.title,
            // Counts are recorded once the comments have really been read
            commentCount: dirty ? null : post.commentCount,
            lastCommentAt: dirty ? null : post.lastCommentAt,
            updatedAt: post.updatedAt,
            dirty,
            ...(dirty ? { dirtySince: nowIso } : {}),
            checkedAt: dirty ? null : nowIso,
          };
        } else {
          known.slug = post.slug || known.slug;
          known.title = post.title || known.title;
          const newerComment =
            post.lastCommentAt !== null &&
            post.lastCommentAt > since &&
            (known.lastCommentAt === null || post.lastCommentAt > known.lastCommentAt);
          // No count remembered means zero: that is what Skool's silence stands for
          const moreComments = post.commentCount !== null && post.commentCount > (known.commentCount ?? 0);
          // The post says nothing about comments but Skool changed it since the
          // last look. Until silence is proven to mean zero, that may be a comment.
          const changedSilently =
            silent &&
            !fieldsProven() &&
            post.updatedAt !== null &&
            post.updatedAt > since &&
            typeof known.updatedAt === "string" &&
            post.updatedAt > known.updatedAt;
          if (newerComment || moreComments || changedSilently) {
            news = true;
            if (!known.dirty) {
              known.dirty = true;
              known.dirtySince = nowIso;
            }
          } else if (!known.dirty && post.commentCount !== null && known.commentCount !== null && post.commentCount < known.commentCount) {
            // A comment was deleted: remember the lower number, or the next new one would go unnoticed
            known.commentCount = post.commentCount;
          } else if (!known.dirty && silent && fieldsProven() && (known.commentCount ?? 0) > 0) {
            // It had comments and now says nothing: they were all deleted
            known.commentCount = 0;
            known.lastCommentAt = null;
          }
          known.updatedAt = post.updatedAt ?? known.updatedAt ?? null;
        }
        if (!news && !post.pinned) sawQuietPost = true;
      }
      // The feed is ordered by latest activity: after a post with nothing new, the rest is older
      if (sawQuietPost) break;
    }
    mark("feed", feedProblem);
    if (feedProblem && (feedSeen.size === 0 || STOPS_THE_RUN.includes(feedProblem.kind))) {
      // Could not even look: the starting point is not taken, so the next run tries again
      return finish(feedProblem);
    }
    if (firstRun) {
      state.baselinedAt = nowIso;
      state.since = baselineSince;
    }

    let stopped: CommunityProblem | null = null;

    // ---- 2. Notifications: mentions and replies in threads the feed scan missed ----
    if (options.notifications !== false) {
      const res = await t.api("/self/notifications?type=all&limit=30");
      if (!res.ok) {
        const problem = apiProblem(res);
        mark("notifications", problem);
        if (STOPS_THE_RUN.includes(problem.kind)) stopped = problem;
      } else {
        const list = parseNotifications(res.data);
        if (!list) {
          mark("notifications", { kind: "structure_changed", detail: "The notifications answer has no list" });
        } else {
          for (const n of list) {
            if (state.notifications[n.id]) continue;
            state.notifications[n.id] = nowIso;
            if (!/comment|mention|reply/i.test(n.action)) continue;
            if (n.createdAt === null || n.createdAt <= since) continue;
            const slug = slugFromLink(n.link, group);
            if (!slug) continue;
            const tracked = Object.values(state.posts).find((p) => p.slug === slug);
            if (tracked) {
              if (!tracked.dirty) {
                tracked.dirty = true;
                tracked.dirtySince = nowIso;
              }
            } else if (!state.dirtySlugs[slug]) {
              state.dirtySlugs[slug] = nowIso;
            }
          }
          mark("notifications", null);
        }
      }
    }

    // ---- 3. Read the conversations that have news ------------------------------
    type Todo = { slug: string; postId: string | null; since: string };
    const todo: Todo[] = [
      ...Object.entries(state.posts)
        .filter(([, p]) => p.dirty && p.slug)
        .map(([postId, p]) => ({ slug: p.slug, postId, since: p.dirtySince ?? nowIso })),
      ...Object.entries(state.dirtySlugs).map(([slug, at]) => ({ slug, postId: null, since: at })),
    ].sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));

    const maxThreads = Math.max(0, options.maxThreads ?? 8);
    let threadsProblem: CommunityProblem | null = null;
    let threadsRead = 0;
    for (const job of todo) {
      if (stopped || threadsRead >= maxThreads) {
        report.counts.deferredThreads += 1;
        continue;
      }
      const read = await readThread(t, group, job.slug, { groupId: state.groupId });
      if (!read.ok) {
        if (read.problem.kind === "not_found") {
          // Deleted meanwhile: nothing to read, stop asking
          if (job.postId) delete state.posts[job.postId];
          delete state.dirtySlugs[job.slug];
          continue;
        }
        threadsProblem = read.problem;
        report.counts.deferredThreads += 1;
        if (STOPS_THE_RUN.includes(read.problem.kind)) stopped = read.problem;
        continue;
      }
      threadsRead += 1;
      state.groupId = read.groupId ?? state.groupId;
      state.groupName = read.groupName ?? state.groupName;
      const post = read.thread.post;
      // A post first met through a notification may itself be new
      if (!job.postId && !state.posts[post.id]) add([itemFromPost(post, ctx)]);
      add(itemsFromThread(read.thread, ctx));

      const seen = feedSeen.get(post.id);
      const previous: TrackedPost | undefined = state.posts[post.id];
      const attempts = previous?.attempts ?? 0;
      const newestComment = read.thread.comments.reduce<string | null>((acc, c) => later(acc, c.createdAt), null);
      const record: TrackedPost = {
        slug: post.slug || job.slug,
        title: post.title,
        commentCount:
          post.commentCount ??
          seen?.commentCount ??
          // Skool gave no number: a whole read is as good as one
          (read.complete ? read.thread.comments.length : (previous?.commentCount ?? null)),
        lastCommentAt: later(later(post.lastCommentAt, seen?.lastCommentAt ?? null), newestComment),
        updatedAt: seen?.updatedAt ?? post.updatedAt ?? previous?.updatedAt ?? null,
        dirty: false,
        checkedAt: nowIso,
      };
      if (!read.complete) {
        report.counts.partialThreads += 1;
        threadsProblem = threadsProblem ?? read.problem;
        // Comments may be missing from what was read: look again on the next runs
        // (a few times, then accept what there is)
        if (attempts + 1 < MAX_THREAD_ATTEMPTS) {
          record.dirty = true;
          record.dirtySince = job.since;
          record.attempts = attempts + 1;
          record.commentCount = previous?.commentCount ?? null;
          record.lastCommentAt = previous?.lastCommentAt ?? null;
        }
      }
      state.posts[post.id] = record;
      delete state.dirtySlugs[job.slug];
    }
    if (todo.length > 0 || threadsProblem) mark("threads", threadsProblem);
    else report.sources.threads = { ok: true, skipped: false, problem: null };
    // A post that says nothing about comments has none: an empty community is
    // not a problem. It is one only with proof: a post whose comments were
    // read, while the feed has never shown a count or a time for any post.
    const hidden = fieldsProven() ? [] : silentPosts.filter((p) => (state.posts[p.id]?.commentCount ?? 0) > 0);
    if (hidden.length > 0 && !threadsProblem) {
      mark("threads", {
        kind: "structure_changed",
        detail: `The feed does not say how many comments a post has, even for ${hidden.length} post(s) that have comments. New comments are found through notifications and post changes only; run \`skool inbox-doctor --shape\` and report its output`,
      });
    }

    // ---- 4. Private messages ---------------------------------------------------
    if (options.messages !== false && !stopped) {
      let messagesProblem: CommunityProblem | null = null;
      const res = await t.api("/self/chat-channels?offset=0&limit=30&last=true&unread-only=false");
      const listed = res.ok ? parseChannelList(res.data) : null;
      if (!res.ok) {
        messagesProblem = apiProblem(res);
      } else if (listed?.kind === "unknown") {
        messagesProblem = { kind: "structure_changed", detail: listed.detail };
      } else if (listed?.kind === "none" && Object.keys(state.channels).length > 0) {
        // No list where there were conversations before: that is not an empty inbox
        messagesProblem = {
          kind: "structure_changed",
          detail: `The conversations answer has no list, though this account had conversations before. The answer was ${describeAnswer(res.data)}`,
        };
      } else {
        let readChannels = 0;
        const maxChannels = Math.max(0, options.maxChannels ?? 5);
        for (const raw of listed?.kind === "list" ? listed.channels : []) {
          const ch = rec(raw);
          const channelId = typeof ch.id === "string" ? ch.id : "";
          if (!channelId) continue;
          const lastAt = toIso(ch.last_message_at ?? ch.lastMessageAt);
          const known = state.channels[channelId];
          const reference = known?.lastMessageAt ?? since;
          if (lastAt === null || lastAt <= reference) {
            if (!known) state.channels[channelId] = { lastMessageAt: lastAt };
            continue;
          }
          if (readChannels >= maxChannels) continue; // waits for the next run
          readChannels += 1;

          // Walk forward from where the last run stopped until the newest message is in hand
          let cursor = known?.cursor ?? FIRST_MESSAGE_CURSOR;
          const collected: ChatMessageLite[] = [];
          let reachedEnd = false;
          let failed = false;
          for (let batch = 0; batch < MAX_MESSAGE_BATCHES && !reachedEnd; batch++) {
            const m = await t.api(`/channels/${channelId}/messages?after=${cursor}&limit=${MESSAGE_BATCH}`);
            if (!m.ok) {
              messagesProblem = apiProblem(m);
              failed = true;
              break;
            }
            const list = parseChatMessages(m.data);
            if (!list) {
              messagesProblem = { kind: "structure_changed", detail: "The messages answer has no list" };
              failed = true;
              break;
            }
            const fresh = list.filter((x) => !collected.some((c) => c.id === x.id));
            collected.push(...fresh);
            const newest = collected.reduce<string | null>((acc, x) => later(acc, x.createdAt), null);
            // The end: the newest message is in hand, or Skool has no more to give
            reachedEnd = (newest !== null && newest >= lastAt) || fresh.length === 0 || list.length < MESSAGE_BATCH;
            if (list.length > 0) cursor = list[list.length - 1].id;
          }
          if (collected.length > 0) add(itemsFromChat(channelId, parsePerson(ch.user), collected, ctx));
          if (failed) {
            if (messagesProblem && STOPS_THE_RUN.includes(messagesProblem.kind)) break;
            continue; // this conversation is read again next run
          }
          if (!reachedEnd) {
            // A very long conversation: keep the place, and go on from there next run
            state.channels[channelId] = { lastMessageAt: known?.lastMessageAt ?? null, cursor };
            messagesProblem = messagesProblem ?? {
              kind: "partial",
              detail: "A private conversation is too long to read in one run; the rest is read on the next run",
            };
          } else {
            const newest = collected.reduce<string | null>((acc, x) => later(acc, x.createdAt), null);
            // Start the next run a few messages back, so new ones still come with their context
            const resumeFrom =
              collected.length > DM_CONTEXT ? collected[collected.length - 1 - DM_CONTEXT].id : known?.cursor;
            state.channels[channelId] = {
              lastMessageAt: later(lastAt, newest),
              ...(resumeFrom ? { cursor: resumeFrom } : {}),
            };
          }
        }
      }
      mark("messages", messagesProblem);
    }

    if (stopped && !report.sources.messages.problem && options.messages !== false) {
      report.sources.messages = { ok: false, skipped: true, problem: null };
    }
    // Used up the allowance or was stopped halfway: nothing is lost, but say so
    return finish(null);
  } finally {
    release();
  }
}
