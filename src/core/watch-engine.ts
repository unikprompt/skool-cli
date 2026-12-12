/**
 * The watcher's decision logic, free of I/O: given the previous state and
 * what was just read from Skool, compute the new state and the events to
 * announce. Everything that can produce a false alarm is decided here.
 *
 * Rules that matter:
 * - A member seen in any successful read exists. Joins are announced at once.
 * - A member is only "gone" after being absent from `confirmPasses`
 *   COMPLETE reads in a row. Partial or failed reads never count.
 * - If half the group vanishes at once, the read is treated as bad.
 * - "No pending requests" is a valid baseline: the first request after an
 *   empty list IS announced.
 */

import type { ListRead, PendingRead, ReadProblem } from "./group-reader.js";
import type { WatchedMember, WatchedPending } from "./skool-pages.js";
import type {
  ChannelHealth,
  DepartedMember,
  StoredMember,
  StoredPending,
  WatchState,
} from "./watch-state.js";

export type WatchChannel = "members" | "pending";

export type WatchEvent =
  | { type: "baseline"; members: number; pending: number | null }
  | { type: "member_joined"; member: WatchedMember; viaPending: boolean }
  | { type: "member_left"; member: DepartedMember; missingSince: string }
  | { type: "tier_changed"; member: WatchedMember; from: string | null; to: string | null }
  | { type: "pending_new"; pending: WatchedPending }
  | { type: "pending_gone"; pending: StoredPending }
  | {
      type: "watch_failing";
      channel: WatchChannel;
      problem: ReadProblem;
      consecutive: number;
      reminder: boolean;
    }
  | { type: "watch_recovered"; channel: WatchChannel }
  | { type: "session_expiring"; expiresAt: string; daysLeft: number }
  | {
      type: "daily_summary";
      members: number;
      pending: number | null;
      byTier: Record<string, number> | null;
      healthy: boolean;
      lastCompleteAt: string | null;
    };

export interface PassOptions {
  /** Complete reads a member must be absent from before the departure is announced */
  confirmPasses: number;
  /** Minimum minutes between first noticing the absence and announcing it (guards against back-to-back runs) */
  confirmMinMinutes: number;
  /** Consecutive failed passes before the user is alerted */
  failThreshold: number;
  /** Hours between reminders while the failure persists */
  reminderHours: number;
  /** Warn this many days before the session expires */
  sessionWarnDays: number;
  /** Local hour (0-23) after which the daily summary goes out; null disables it */
  dailySummaryHour: number | null;
  /** A complete read missing at least this many members AND this share of the group is treated as a bad read */
  massMin: number;
  massRatio: number;
}

export const DEFAULT_PASS_OPTIONS: PassOptions = {
  confirmPasses: 2,
  confirmMinMinutes: 3,
  failThreshold: 3,
  reminderHours: 6,
  sessionWarnDays: 3,
  dailySummaryHour: null,
  massMin: 5,
  massRatio: 0.5,
};

export interface PassInput {
  now: Date;
  /** null: members were not read this pass */
  members: ListRead<WatchedMember> | null;
  /**
   * Use the member read for health and failure alerts only: no baseline,
   * no join/leave/tier decisions. For pending-only watching, so that it
   * never consumes member events another watcher should announce.
   */
  membersHealthOnly?: boolean;
  /** null: pending requests were not read this pass */
  pending: PendingRead | null;
  /** false: the user turned pending watching off (as opposed to a pass that skipped it) */
  pendingWatched?: boolean;
  sessionExpiresAt: Date | null;
  /** Local calendar date (YYYY-MM-DD) and hour, for the daily summary */
  localDate: string;
  localHour: number;
}

export interface PassOutput {
  state: WatchState;
  events: WatchEvent[];
}

const MAX_DEPARTED = 500;
/** Problems the user must fix by hand: alert on the first occurrence */
const IMMEDIATE_PROBLEMS = new Set(["no_session", "session_expired", "no_access"]);

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function updateHealth(
  h: ChannelHealth,
  channel: WatchChannel,
  read: { ok: boolean; complete: boolean; problem: ReadProblem | null },
  now: Date,
  opts: PassOptions,
  events: WatchEvent[]
): void {
  const at = now.toISOString();
  if (read.ok) h.lastOkAt = at;

  if (!read.problem) {
    if (h.alertedAt) events.push({ type: "watch_recovered", channel });
    h.consecutiveFailures = 0;
    h.alertedAt = null;
    h.alertedKind = null;
    if (read.complete) h.lastCompleteAt = at;
    return;
  }

  h.consecutiveFailures += 1;
  h.lastProblem = { ...read.problem, at };
  const immediate = IMMEDIATE_PROBLEMS.has(read.problem.kind);
  const threshold = immediate ? 1 : opts.failThreshold;
  const alert = (reminder: boolean) => {
    events.push({
      type: "watch_failing",
      channel,
      problem: read.problem as ReadProblem,
      consecutive: h.consecutiveFailures,
      reminder,
    });
    h.alertedAt = at;
    h.alertedKind = (read.problem as ReadProblem).kind;
  };

  if (!h.alertedAt) {
    if (h.consecutiveFailures >= threshold) alert(false);
  } else if (immediate && h.alertedKind !== read.problem.kind) {
    // The streak turned into something only the user can fix (e.g. a
    // firewall block followed by an expired session): say so now
    alert(false);
  } else if (now.getTime() - Date.parse(h.alertedAt) >= opts.reminderHours * 3_600_000) {
    alert(true);
  }
}

function toStored(m: WatchedMember, at: string, prev?: StoredMember): StoredMember {
  return {
    id: m.id,
    handle: m.handle,
    firstName: m.firstName,
    lastName: m.lastName,
    name: m.name,
    role: m.role,
    tier: m.tier,
    joinedAt: m.joinedAt ?? prev?.joinedAt ?? null,
    firstSeenAt: prev?.firstSeenAt ?? at,
    lastSeenAt: at,
  };
}

function applyMembers(
  state: WatchState,
  input: PassInput,
  opts: PassOptions,
  events: WatchEvent[]
): void {
  const read = input.members;
  if (!read) return;
  if (input.membersHealthOnly) {
    updateHealth(state.health.members, "members", read, input.now, opts, events);
    return;
  }
  const at = input.now.toISOString();
  let problem = read.problem;
  let complete = read.complete;

  if (read.ok) {
    if (read.groupName) state.groupName = read.groupName;
    const current = new Map(read.items.map((m) => [m.id, m]));
    const anyTier = read.items.some((m) => m.tier !== null);
    state.tiersAvailable = anyTier;

    if (!state.membersBaselinedAt) {
      // The first snapshot must be complete, or members on unread pages
      // would later look like new arrivals.
      if (complete) {
        for (const m of read.items) state.members[m.id] = toStored(m, at);
        state.membersBaselinedAt = at;
        events.push({
          type: "baseline",
          members: read.items.length,
          pending: input.pending?.ok ? input.pending.items.length : null,
        });
      }
    } else {
      // Bad-read brake: a complete-looking read that loses half the group
      if (complete) {
        const known = Object.keys(state.members);
        const missing = known.filter((id) => !current.has(id)).length;
        if (missing >= opts.massMin && missing >= Math.ceil(known.length * opts.massRatio)) {
          complete = false;
          problem = {
            kind: "suspicious",
            detail: `${missing} of ${known.length} members vanished in one read; not trusting it`,
          };
        }
      }

      for (const m of read.items) {
        const prev = state.members[m.id];
        if (!prev) {
          events.push({ type: "member_joined", member: m, viaPending: m.id in state.pending });
        } else if (prev.tier !== m.tier && prev.tier !== null && (m.tier !== null || anyTier)) {
          events.push({ type: "tier_changed", member: m, from: prev.tier, to: m.tier });
        }
        // Seen again: any pending departure is cancelled
        state.members[m.id] = toStored(m, at, prev);
      }

      if (complete) {
        for (const id of Object.keys(state.members)) {
          if (current.has(id)) continue;
          const m = state.members[id];
          m.missingPasses = (m.missingPasses ?? 0) + 1;
          m.missingSince ??= at;
          const waited = input.now.getTime() - Date.parse(m.missingSince);
          if (m.missingPasses >= opts.confirmPasses && waited >= opts.confirmMinMinutes * 60_000) {
            const departed: DepartedMember = {
              id: m.id,
              handle: m.handle,
              name: m.name,
              tier: m.tier,
              joinedAt: m.joinedAt,
              leftDetectedAt: at,
            };
            events.push({ type: "member_left", member: departed, missingSince: m.missingSince });
            state.departed.push(departed);
            delete state.members[id];
          }
        }
        if (state.departed.length > MAX_DEPARTED) {
          state.departed = state.departed.slice(-MAX_DEPARTED);
        }
      }
    }
  }

  updateHealth(state.health.members, "members", { ok: read.ok, complete, problem }, input.now, opts, events);
}

function applyPending(
  state: WatchState,
  input: PassInput,
  opts: PassOptions,
  events: WatchEvent[]
): void {
  if (input.pendingWatched !== undefined) state.pendingWatched = input.pendingWatched;
  if (input.pendingWatched === false) {
    // Turned off by the user: an old failure must not linger in summaries
    const h = state.health.pending;
    h.consecutiveFailures = 0;
    h.alertedAt = null;
    h.alertedKind = null;
    return;
  }
  const read = input.pending;
  if (!read) return;
  const at = input.now.toISOString();

  if (read.ok) {
    if (read.variant) state.pendingVariant = read.variant;
    const current = new Map(read.items.map((p) => [p.id, p]));

    // Requests already waiting when the watcher starts are announced too:
    // they still need a decision, and no state exists that could repeat them.
    for (const p of read.items) {
      if (state.pending[p.id]) {
        delete state.pending[p.id].missingPasses;
        continue;
      }
      events.push({ type: "pending_new", pending: p });
      state.pending[p.id] = {
        id: p.id,
        handle: p.handle,
        name: p.name,
        requestedAt: p.requestedAt,
        firstSeenAt: at,
      };
    }
    state.pendingBaselinedAt ??= at;

    if (read.complete) {
      for (const id of Object.keys(state.pending)) {
        if (current.has(id)) continue;
        const p = state.pending[id];
        p.missingPasses = (p.missingPasses ?? 0) + 1;
        // Approved (now a member): forget at once. Otherwise wait for a
        // second read, so one empty answer does not re-announce everybody.
        if (id in state.members || p.missingPasses >= opts.confirmPasses) {
          events.push({ type: "pending_gone", pending: p });
          delete state.pending[id];
        }
      }
    }
  }

  updateHealth(state.health.pending, "pending", read, input.now, opts, events);
}

function tierCounts(state: WatchState): Record<string, number> | null {
  if (!state.tiersAvailable) return null;
  const out: Record<string, number> = {};
  for (const m of Object.values(state.members)) {
    const key = m.tier ?? "unknown";
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/** Number of requests waiting, or null when pending requests are not being watched */
function pendingCount(state: WatchState): number | null {
  return state.pendingWatched && state.pendingBaselinedAt ? Object.keys(state.pending).length : null;
}

/** Apply one pass. Does not mutate `prev`. */
export function applyPass(
  prev: WatchState,
  input: PassInput,
  options: Partial<PassOptions> = {}
): PassOutput {
  const opts = { ...DEFAULT_PASS_OPTIONS, ...options };
  const state = clone(prev);
  const events: WatchEvent[] = [];
  state.lastRunAt = input.now.toISOString();

  // Members first, so a request approved between passes is tagged as such
  // before the pending step drops it.
  applyMembers(state, input, opts, events);
  applyPending(state, input, opts, events);

  // Session about to expire: one warning per expiry date
  if (input.sessionExpiresAt) {
    const msLeft = input.sessionExpiresAt.getTime() - input.now.getTime();
    const daysLeft = msLeft / 86_400_000;
    const key = input.sessionExpiresAt.toISOString();
    if (daysLeft > 0 && daysLeft <= opts.sessionWarnDays && state.sessionWarnedFor !== key) {
      events.push({ type: "session_expiring", expiresAt: key, daysLeft: Math.ceil(daysLeft) });
      state.sessionWarnedFor = key;
    }
  }

  // Daily summary doubles as a heartbeat: if it stops arriving, the watcher is not running
  if (
    opts.dailySummaryHour !== null &&
    state.membersBaselinedAt &&
    input.localHour >= opts.dailySummaryHour &&
    state.lastSummaryDate !== input.localDate
  ) {
    const h = state.health;
    events.push({
      type: "daily_summary",
      members: Object.keys(state.members).length,
      pending: pendingCount(state),
      byTier: tierCounts(state),
      // "Failing" means the user has been alerted, not a single blip
      healthy: !h.members.alertedAt && !h.pending.alertedAt,
      lastCompleteAt: h.members.lastCompleteAt,
    });
    state.lastSummaryDate = input.localDate;
  }

  return { state, events };
}

// ------------------------------------------------------------------
// Stable JSON snapshot for other programs
// ------------------------------------------------------------------

export const SNAPSHOT_SCHEMA_VERSION = 1;

export interface WatchSnapshot {
  schemaVersion: number;
  group: string;
  groupName: string | null;
  generatedAt: string;
  read: {
    /** Last pass that read the member list without any problem */
    healthy: boolean;
    lastRunAt: string | null;
    lastOkAt: string | null;
    /** Last time the WHOLE member list was read; trust `members` as of this moment */
    lastCompleteAt: string | null;
    consecutiveFailures: number;
    problem: { kind: string; detail: string; at: string } | null;
    pendingHealthy: boolean;
    pendingLastOkAt: string | null;
  };
  tiers: { available: boolean };
  counts: {
    members: number;
    pending: number | null;
    byTier: Record<string, number> | null;
    departuresAwaitingConfirmation: number;
  };
  members: {
    id: string;
    handle: string;
    name: string;
    firstName: string;
    lastName: string;
    role: string;
    tier: string | null;
    joinedAt: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
    status: "active" | "missing_unconfirmed";
  }[];
  pending: { id: string; handle: string; name: string; requestedAt: string | null; firstSeenAt: string }[];
  departed: DepartedMember[];
}

/** Build the stable snapshot other programs read. Field names here are a contract. */
export function buildSnapshot(state: WatchState, now: Date): WatchSnapshot {
  const hm = state.health.members;
  const hp = state.health.pending;
  const members = Object.values(state.members)
    .map((m) => ({
      id: m.id,
      handle: m.handle,
      name: m.name,
      firstName: m.firstName,
      lastName: m.lastName,
      role: m.role,
      tier: m.tier,
      joinedAt: m.joinedAt,
      firstSeenAt: m.firstSeenAt,
      lastSeenAt: m.lastSeenAt,
      status: (m.missingPasses ? "missing_unconfirmed" : "active") as "active" | "missing_unconfirmed",
    }))
    .sort((a, b) => (a.joinedAt ?? "").localeCompare(b.joinedAt ?? "") || a.id.localeCompare(b.id));

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    group: state.group,
    groupName: state.groupName,
    generatedAt: now.toISOString(),
    read: {
      healthy: hm.consecutiveFailures === 0 && state.membersBaselinedAt !== null,
      lastRunAt: state.lastRunAt,
      lastOkAt: hm.lastOkAt,
      lastCompleteAt: hm.lastCompleteAt,
      consecutiveFailures: hm.consecutiveFailures,
      problem: hm.consecutiveFailures > 0 ? hm.lastProblem : null,
      pendingHealthy: state.pendingWatched && hp.consecutiveFailures === 0 && state.pendingBaselinedAt !== null,
      pendingLastOkAt: hp.lastOkAt,
    },
    tiers: { available: state.tiersAvailable },
    counts: {
      members: members.length,
      pending: pendingCount(state),
      byTier: tierCounts(state),
      departuresAwaitingConfirmation: members.filter((m) => m.status === "missing_unconfirmed").length,
    },
    members,
    pending: state.pendingWatched
      ? Object.values(state.pending).map(({ id, handle, name, requestedAt, firstSeenAt }) => ({
          id,
          handle,
          name,
          requestedAt,
          firstSeenAt,
        }))
      : [],
    departed: state.departed,
  };
}
