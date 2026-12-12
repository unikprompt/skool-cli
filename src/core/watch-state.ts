/**
 * Persistent state of the group watcher: one JSON file per group.
 *
 * Written atomically (temp file + rename) with a backup of the previous
 * version, and never silently reset: a corrupt file is an error the
 * watcher reports, because quietly starting over would lose every alert
 * in flight and re-baseline the member list.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  copyFileSync,
  unlinkSync,
  chmodSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { getDataDir } from "./config.js";
import type { ReadProblem } from "./group-reader.js";

export const STATE_VERSION = 2;

export interface StoredMember {
  id: string;
  handle: string;
  firstName: string;
  lastName: string;
  name: string;
  role: string;
  tier: string | null;
  joinedAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Set while the member is absent from complete reads but not yet confirmed gone */
  missingSince?: string;
  missingPasses?: number;
}

export interface StoredPending {
  id: string;
  handle: string;
  name: string;
  requestedAt: string | null;
  firstSeenAt: string;
  /** Complete reads in a row the request was absent from (not yet forgotten) */
  missingPasses?: number;
}

export interface DepartedMember {
  id: string;
  handle: string;
  name: string;
  tier: string | null;
  joinedAt: string | null;
  /** When the watcher confirmed the departure (not the exact moment the member left) */
  leftDetectedAt: string;
}

export interface OutboxMessage {
  id: string;
  /** Telegram HTML text */
  text: string;
  createdAt: string;
  attempts: number;
}

export interface ChannelHealth {
  consecutiveFailures: number;
  lastProblem: (ReadProblem & { at: string }) | null;
  /** When the user was told about the current failure streak; null when healthy or not yet told */
  alertedAt: string | null;
  /** Problem kind the user was last told about */
  alertedKind?: string | null;
  lastOkAt: string | null;
  lastCompleteAt: string | null;
}

export interface WatchState {
  version: number;
  group: string;
  groupName: string | null;
  createdAt: string;
  lastRunAt: string | null;
  members: Record<string, StoredMember>;
  membersBaselinedAt: string | null;
  pending: Record<string, StoredPending>;
  pendingBaselinedAt: string | null;
  pendingVariant: string | null;
  /** Whether the last pass was asked to watch pending requests */
  pendingWatched: boolean;
  departed: DepartedMember[];
  outbox: OutboxMessage[];
  health: { members: ChannelHealth; pending: ChannelHealth };
  /** Expiry date (ISO) already warned about, so the warning is sent once */
  sessionWarnedFor: string | null;
  /** Local date (YYYY-MM-DD) of the last daily summary */
  lastSummaryDate: string | null;
  /** Whether the last successful read carried tier information */
  tiersAvailable: boolean;
}

export function newChannelHealth(): ChannelHealth {
  return {
    consecutiveFailures: 0,
    lastProblem: null,
    alertedAt: null,
    lastOkAt: null,
    lastCompleteAt: null,
  };
}

export function newWatchState(group: string, now: Date): WatchState {
  return {
    version: STATE_VERSION,
    group,
    groupName: null,
    createdAt: now.toISOString(),
    lastRunAt: null,
    members: {},
    membersBaselinedAt: null,
    pending: {},
    pendingBaselinedAt: null,
    pendingVariant: null,
    pendingWatched: false,
    departed: [],
    outbox: [],
    health: { members: newChannelHealth(), pending: newChannelHealth() },
    sessionWarnedFor: null,
    lastSummaryDate: null,
    tiersAvailable: false,
  };
}

function safeSlug(group: string): string {
  return group.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function watchDir(): string {
  return join(getDataDir(), "watch");
}

export function statePath(group: string): string {
  return join(watchDir(), `${safeSlug(group)}.json`);
}

export function tierConfigPath(group: string): string {
  return join(watchDir(), `${safeSlug(group)}.config.json`);
}

export function logPath(group: string): string {
  return join(getDataDir(), "logs", `watch-${safeSlug(group)}.log`);
}

export class CorruptStateError extends Error {
  constructor(
    public path: string,
    reason: string
  ) {
    super(`Watch state file is unreadable (${reason}): ${path}`);
    this.name = "CorruptStateError";
  }
}

function parseState(raw: string, group: string, path: string): WatchState {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new CorruptStateError(path, "invalid JSON");
  }
  const s = data as Partial<WatchState> | null;
  if (!s || typeof s !== "object" || typeof s.members !== "object" || s.members === null) {
    throw new CorruptStateError(path, "unexpected shape");
  }
  if (s.version !== STATE_VERSION) {
    throw new CorruptStateError(path, `unsupported version ${String(s.version)}`);
  }
  // Fill anything a previous build did not write
  const base = newWatchState(group, new Date(s.createdAt ?? Date.now()));
  return {
    ...base,
    ...s,
    group,
    health: {
      members: { ...newChannelHealth(), ...(s.health?.members ?? {}) },
      pending: { ...newChannelHealth(), ...(s.health?.pending ?? {}) },
    },
    pending: s.pending ?? {},
    departed: Array.isArray(s.departed) ? s.departed : [],
    outbox: Array.isArray(s.outbox) ? s.outbox : [],
  } as WatchState;
}

/**
 * Load the state of a group. Returns null when the group has never been
 * watched. If the main file is damaged, falls back to the backup written
 * on the previous save; throws CorruptStateError if both are unusable.
 */
export function loadState(group: string): WatchState | null {
  const path = statePath(group);
  const backup = `${path}.bak`;
  if (!existsSync(path)) {
    if (existsSync(backup)) return parseState(readFileSync(backup, "utf-8"), group, backup);
    return null;
  }
  try {
    return parseState(readFileSync(path, "utf-8"), group, path);
  } catch (error) {
    if (existsSync(backup)) {
      try {
        return parseState(readFileSync(backup, "utf-8"), group, backup);
      } catch {
        // fall through to the original error
      }
    }
    throw error;
  }
}

/** Save the state atomically, keeping the previous version as .bak. */
export function saveState(state: WatchState): void {
  const dir = watchDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = statePath(state.group);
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

// ------------------------------------------------------------------
// Lock: one pass per group at a time (launchd run + a manual run)
// ------------------------------------------------------------------

const LOCK_STALE_MS = 15 * 60 * 1000;

function lockPath(group: string): string {
  return join(watchDir(), `${safeSlug(group)}.lock`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Try to take the per-group lock. Returns a release function, or null if another pass is running. */
export function acquireLock(group: string, now: Date = new Date()): (() => void) | null {
  return acquireLockFile(lockPath(group), now);
}

/** Same lock, for any lock file (the inbox keeps its own, next to its state). */
export function acquireLockFile(path: string, now: Date = new Date()): (() => void) | null {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (existsSync(path)) {
    try {
      const held = JSON.parse(readFileSync(path, "utf-8")) as { pid: number; at: number; host: string };
      const age = now.getTime() - held.at;
      // A timestamp from the future (clock corrected after a crash) is stale too
      const fresh = age >= 0 && age < LOCK_STALE_MS;
      if (fresh && held.host === hostname() && held.pid !== process.pid && pidAlive(held.pid)) {
        return null;
      }
    } catch {
      // Unreadable lock: treat as stale
    }
    try {
      unlinkSync(path);
    } catch {
      // Someone else removed it
    }
  }

  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, at: now.getTime(), host: hostname() }), {
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    return null;
  }
  return () => {
    try {
      // Only remove the lock if it is still ours
      const held = JSON.parse(readFileSync(path, "utf-8")) as { pid: number };
      if (held.pid === process.pid) unlinkSync(path);
    } catch {
      // Already gone
    }
  };
}
