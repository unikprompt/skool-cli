/**
 * Local memory of the inbox: one JSON file per group, in
 * ~/.skool-cli/inbox/. It remembers what was already handed over and what
 * was marked as handled, so nothing is delivered twice and nothing is lost
 * if the program is restarted.
 *
 * Written atomically (temp file + rename) with a backup, owner-only. A
 * damaged file is an error, never a silent reset: starting over would hand
 * everything over again.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "./config.js";
import type { Person } from "./skool-threads.js";
import type { CommunityProblem } from "./thread-reader.js";
import { acquireLockFile } from "./watch-state.js";

export const INBOX_STATE_VERSION = 1;

export type InboxItemType = "post" | "comment" | "reply" | "dm";

export interface InboxItem {
  /** Stable identifier: "post:<id>", "comment:<id>" or "dm:<id>" */
  id: string;
  /** post = new publication, comment = comment on a post, reply = answer to a comment, dm = private message */
  type: InboxItemType;
  /** The text mentions the account owner */
  mentionsMe: boolean;
  /** Addressed to the account owner: a comment on their post, a reply to their comment, or a private message */
  toMe: boolean;
  author: Person;
  text: string;
  url: string;
  createdAt: string | null;
  /** When the inbox first saw it */
  firstSeenAt: string;
  /** What is needed to understand it and answer */
  context: {
    post?: { id: string; title: string; url: string; author: Person; text: string };
    /** The comment this one answers (replies only) */
    parent?: { id: string; author: Person; text: string } | null;
    /** Earlier comments of the same thread, oldest first */
    thread?: { id: string; author: Person; text: string; createdAt: string | null }[];
    /** Private messages: the conversation and its last messages before this one */
    conversation?: {
      channelId: string;
      with: Person;
      previous: { id: string; fromMe: boolean; text: string; createdAt: string | null }[];
    };
  };
  /** What `skool reply` needs to answer this item (null for private messages and when it cannot be answered in place) */
  replyTo: { postId: string; parentId: string; mention: string | null } | null;
}

export interface TrackedPost {
  slug: string;
  title: string;
  /** Comments it had at the last good look (null: the feed did not say, which Skool does for zero) */
  commentCount: number | null;
  lastCommentAt: string | null;
  /** Skool's "last changed" time of the post at the last look */
  updatedAt?: string | null;
  /** Its comments must be read (again): set when a change is noticed, cleared after a good read */
  dirty: boolean;
  dirtySince?: string;
  /** Runs in which it was read only in part without finding the news */
  attempts?: number;
  checkedAt: string | null;
}

export interface TrackedChannel {
  lastMessageAt: string | null;
  /** Message id to continue reading from on the next run */
  cursor?: string;
}

export interface SourceHealth {
  consecutiveFailures: number;
  lastOkAt: string | null;
  problem: (CommunityProblem & { at: string }) | null;
}

export type InboxSource = "feed" | "threads" | "notifications" | "messages";

export interface InboxState {
  version: number;
  group: string;
  groupId: string | null;
  groupName: string | null;
  /** The account that owns the session (its own posts and comments are never items) */
  selfId: string | null;
  /** When the first run took its starting point; null until then */
  baselinedAt: string | null;
  /** Nothing created before this moment is ever an item */
  since: string | null;
  posts: Record<string, TrackedPost>;
  /** Posts known only by their link (from a notification), waiting to be read */
  dirtySlugs: Record<string, string>;
  /** Notifications already taken into account */
  notifications: Record<string, string>;
  channels: Record<string, TrackedChannel>;
  /** Handed over and not yet marked as handled */
  items: Record<string, InboxItem>;
  /** Marked as handled: id -> when */
  done: Record<string, string>;
  health: Record<InboxSource, SourceHealth>;
  /**
   * When the feed first showed a comment count or a last-comment time on
   * some post. Until then it is not proven that this program knows where
   * Skool puts them, so the inbox also looks at posts in other ways.
   */
  feedCommentFieldsSeenAt?: string | null;
  lastRunAt: string | null;
  lastOkAt: string | null;
}

export function newSourceHealth(): SourceHealth {
  return { consecutiveFailures: 0, lastOkAt: null, problem: null };
}

export function newInboxState(group: string): InboxState {
  return {
    version: INBOX_STATE_VERSION,
    group,
    groupId: null,
    groupName: null,
    selfId: null,
    baselinedAt: null,
    since: null,
    posts: {},
    dirtySlugs: {},
    notifications: {},
    channels: {},
    items: {},
    done: {},
    health: {
      feed: newSourceHealth(),
      threads: newSourceHealth(),
      notifications: newSourceHealth(),
      messages: newSourceHealth(),
    },
    lastRunAt: null,
    lastOkAt: null,
  };
}

function safeSlug(group: string): string {
  return group.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function inboxDir(): string {
  return join(getDataDir(), "inbox");
}

export function inboxStatePath(group: string): string {
  return join(inboxDir(), `${safeSlug(group)}.json`);
}

/** One line per inbox run and per comment sent: counts and codes, never names or texts */
export function inboxLogPath(group: string): string {
  return join(getDataDir(), "logs", `inbox-${safeSlug(group)}.log`);
}

/** Record of comments sent with `skool reply` (to refuse accidental repeats) */
export function sentLogPath(group: string): string {
  return join(inboxDir(), `${safeSlug(group)}.sent.json`);
}

export class CorruptInboxError extends Error {
  constructor(path: string, why: string) {
    super(`Inbox state file is unreadable (${why}): ${path}`);
    this.name = "CorruptInboxError";
  }
}

function parse(raw: string, group: string, path: string): InboxState {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new CorruptInboxError(path, "invalid JSON");
  }
  const s = data as Partial<InboxState> | null;
  if (!s || typeof s !== "object" || typeof s.items !== "object" || typeof s.done !== "object" || !s.items || !s.done) {
    throw new CorruptInboxError(path, "unexpected shape");
  }
  if (typeof s.version === "number" && s.version > INBOX_STATE_VERSION) {
    throw new CorruptInboxError(path, `written by a newer skool-cli (version ${s.version})`);
  }
  // Fill in anything an older file lacks
  const fresh = newInboxState(group);
  return {
    ...fresh,
    ...s,
    group,
    version: INBOX_STATE_VERSION,
    posts: s.posts ?? {},
    dirtySlugs: s.dirtySlugs ?? {},
    notifications: s.notifications ?? {},
    channels: s.channels ?? {},
    health: { ...fresh.health, ...(s.health ?? {}) },
  } as InboxState;
}

/** Load the inbox memory of a group. null if it never ran. Throws CorruptInboxError if damaged. */
export function loadInboxState(group: string): InboxState | null {
  const path = inboxStatePath(group);
  const backup = `${path}.bak`;
  if (!existsSync(path)) {
    return existsSync(backup) ? parse(readFileSync(backup, "utf-8"), group, backup) : null;
  }
  try {
    return parse(readFileSync(path, "utf-8"), group, path);
  } catch (error) {
    if (existsSync(backup)) {
      try {
        return parse(readFileSync(backup, "utf-8"), group, backup);
      } catch {
        // Fall through to the original error
      }
    }
    throw error;
  }
}

export function saveInboxState(state: InboxState): void {
  const dir = inboxDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = inboxStatePath(state.group);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf-8", mode: 0o600 });
  if (existsSync(path)) {
    try {
      copyFileSync(path, `${path}.bak`);
      chmodSync(`${path}.bak`, 0o600);
    } catch {
      // A missing backup is not worth failing the save
    }
  }
  renameSync(tmp, path);
}

/** Locks held by THIS process (the lock file alone cannot tell two runs of one process apart) */
const heldHere = new Set<string>();

/**
 * One inbox operation per group at a time: across processes (lock file)
 * and inside one process (the MCP server answers several calls at once).
 * Returns the function that releases it, or null if it is taken.
 */
export function acquireInboxLock(group: string, now: Date = new Date()): (() => void) | null {
  return acquireNamed(join(inboxDir(), `${safeSlug(group)}.lock`), now);
}

/** One comment being sent per group at a time (so two identical sends cannot both pass the repeat check). */
export function acquireSendLock(group: string, now: Date = new Date()): (() => void) | null {
  return acquireNamed(join(inboxDir(), `${safeSlug(group)}.send.lock`), now);
}

function acquireNamed(path: string, now: Date): (() => void) | null {
  if (heldHere.has(path)) return null;
  const release = acquireLockFile(path, now);
  if (!release) return null;
  heldHere.add(path);
  return () => {
    heldHere.delete(path);
    release();
  };
}

/** Items waiting to be handled, oldest first. */
export function pendingItems(state: InboxState): InboxItem[] {
  return Object.values(state.items).sort((a, b) => {
    const ta = a.createdAt ?? a.firstSeenAt;
    const tb = b.createdAt ?? b.firstSeenAt;
    return ta === tb ? a.id.localeCompare(b.id) : ta < tb ? -1 : 1;
  });
}

export interface DoneResult {
  /** Marked as handled now */
  marked: string[];
  /** Were already marked */
  already: string[];
  /** Not in the inbox at all */
  unknown: string[];
}

/** Mark items as handled, by id. They will not be handed over again. */
export function markDone(state: InboxState, ids: string[], now: Date): DoneResult {
  const result: DoneResult = { marked: [], already: [], unknown: [] };
  for (const id of [...new Set(ids.map((i) => i.trim()).filter(Boolean))]) {
    if (state.items[id]) {
      delete state.items[id];
      state.done[id] = now.toISOString();
      result.marked.push(id);
    } else if (state.done[id]) {
      result.already.push(id);
    } else {
      result.unknown.push(id);
    }
  }
  return result;
}
