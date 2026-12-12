/**
 * One watcher pass, end to end: lock, load state, deliver queued alerts,
 * read Skool, decide, save, deliver. All side effects come in through
 * `RunnerDeps`, so the whole pass runs in tests with fake pages and a fake
 * Telegram.
 *
 * Alert delivery is at-least-once: events are written to the outbox in the
 * same atomic save as the snapshot they came from, and only removed after
 * Telegram accepts them. A crash or a Telegram outage delays alerts, it
 * does not lose them.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { PageFetcher, SessionInfo } from "./page-fetch.js";
import { readMembers, readPending, type PendingRead, type SessionChecker } from "./group-reader.js";
import type { TierConfig } from "./skool-pages.js";
import {
  applyPass,
  buildSnapshot,
  type PassOptions,
  type WatchEvent,
  type WatchSnapshot,
} from "./watch-engine.js";
import { formatEvent, packMessages, stripHtml, type WatchLang } from "./watch-messages.js";
import {
  acquireLock,
  CorruptStateError,
  loadState,
  logPath,
  newWatchState,
  saveState,
  statePath,
  tierConfigPath,
  type WatchState,
} from "./watch-state.js";

export type TelegramSender = (text: string) => Promise<{ success: boolean; message: string }>;

export interface RunnerDeps {
  fetchPage: PageFetcher;
  checkSession: SessionChecker;
  getSessionInfo: () => SessionInfo;
  /** null when Telegram is not configured: alerts go to the console instead */
  send: TelegramSender | null;
  now: () => Date;
  log: (message: string) => void;
  /** Where alert texts go when Telegram is not configured */
  print?: (text: string) => void;
  pageDelayMs?: number;
}

export interface RunnerOptions {
  group: string;
  /** Read pending requests too (needs owner/admin session) */
  watchPending: boolean;
  /** Announce joins, departures and tier changes (false = pending requests only) */
  notifyMembers: boolean;
  lang: WatchLang;
  tier: TierConfig | null;
  pass: Partial<PassOptions>;
}

export type PassStatus =
  /** Everything read and complete */
  | "ok"
  /** Read, but something was partial (e.g. pending tab unavailable, list not provably complete) */
  | "degraded"
  /** The member list could not be read */
  | "failed"
  /** Another pass for this group is running */
  | "locked"
  /** The state file is damaged */
  | "state_error";

export interface PassReport {
  status: PassStatus;
  events: WatchEvent[];
  snapshot: WatchSnapshot | null;
  /** Alerts delivered to Telegram (or printed) during this pass */
  delivered: number;
  /** Alerts still waiting in the outbox */
  queued: number;
  detail: string;
}

const OUTBOX_MAX_AGE_MS = 7 * 86_400_000;
const OUTBOX_MAX = 300;
const MEMBER_EVENTS = new Set(["baseline", "member_joined", "member_left", "tier_changed"]);

function localDateHour(d: Date): { localDate: string; localHour: number } {
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    localDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    localHour: d.getHours(),
  };
}

/** Deliver queued alerts in order. Stops at the first failure so order is kept. */
async function flushOutbox(state: WatchState, deps: RunnerDeps): Promise<number> {
  const now = deps.now().getTime();
  const before = state.outbox.length;
  state.outbox = state.outbox
    .filter((m) => now - Date.parse(m.createdAt) < OUTBOX_MAX_AGE_MS)
    .slice(-OUTBOX_MAX);
  if (state.outbox.length < before) {
    deps.log(`outbox: dropped ${before - state.outbox.length} alert(s) older than 7 days`);
    saveState(state);
  }

  let delivered = 0;
  while (state.outbox.length > 0) {
    const msg = state.outbox[0];
    if (!deps.send) {
      (deps.print ?? console.log)(`\n${stripHtml(msg.text)}\n`);
    } else {
      const result = await deps.send(msg.text);
      if (!result.success) {
        msg.attempts += 1;
        saveState(state);
        deps.log(`telegram: delivery failed (attempt ${msg.attempts}): ${result.message}`);
        break;
      }
    }
    state.outbox.shift();
    delivered += 1;
    // Save after every delivery: a crash here repeats at most one alert
    saveState(state);
  }
  return delivered;
}

/** A damaged state file cannot record that the user was told, so use a marker file. */
async function reportCorruptState(group: string, error: CorruptStateError, deps: RunnerDeps, lang: WatchLang) {
  deps.log(`state: ${error.message}`);
  const marker = `${statePath(group)}.corrupt-alerted`;
  if (existsSync(marker) || !deps.send) return;
  const text =
    lang === "es"
      ? `⚠️ <b>El vigía de ${group} está detenido</b>\nSu archivo de estado está dañado y no se puede leer.\nCorre en tu Mac: skool watch -g ${group} --once --rebaseline`
      : `⚠️ <b>The watcher for ${group} is stopped</b>\nIts state file is damaged.\nRun: skool watch -g ${group} --once --rebaseline`;
  const sent = await deps.send(text);
  if (sent.success) {
    try {
      writeFileSync(marker, deps.now().toISOString());
    } catch {
      // Worst case the alert repeats on the next pass
    }
  }
}

function describeEvents(events: WatchEvent[]): string {
  if (events.length === 0) return "none";
  const counts = new Map<string, number>();
  for (const e of events) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  return [...counts.entries()].map(([t, n]) => `${t}=${n}`).join(" ");
}

/** Run one complete pass for a group. Never throws for expected failures. */
export async function runPass(deps: RunnerDeps, options: RunnerOptions): Promise<PassReport> {
  const { group } = options;
  const release = acquireLock(group, deps.now());
  if (!release) {
    deps.log("skipped: another pass for this group is still running");
    return { status: "locked", events: [], snapshot: null, delivered: 0, queued: 0, detail: "locked" };
  }

  try {
    let state: WatchState;
    try {
      state = loadState(group) ?? newWatchState(group, deps.now());
    } catch (error) {
      if (error instanceof CorruptStateError) {
        await reportCorruptState(group, error, deps, options.lang);
        return {
          status: "state_error",
          events: [],
          snapshot: null,
          delivered: 0,
          queued: 0,
          detail: error.message,
        };
      }
      throw error;
    }

    // Alerts left over from a previous run go out first
    let delivered = await flushOutbox(state, deps);

    const readOpts = {
      tier: options.tier,
      checkSession: deps.checkSession,
      pageDelayMs: deps.pageDelayMs,
    };
    const members = await readMembers(deps.fetchPage, group, readOpts);

    let pending: PendingRead | null = null;
    if (options.watchPending && members.ok) {
      pending = await readPending(deps.fetchPage, group, new Set(members.items.map((m) => m.id)), {
        ...readOpts,
        preferredVariant: state.pendingVariant,
      });
    }

    const now = deps.now();
    const out = applyPass(
      state,
      { now, members, pending, sessionExpiresAt: deps.getSessionInfo().expiresAt, ...localDateHour(now) },
      options.pass
    );
    state = out.state;

    const ctx = { group: state.groupName ?? group, lang: options.lang, now };
    const blocks = out.events
      .filter((e) => options.notifyMembers || !MEMBER_EVENTS.has(e.type))
      .map((e) => formatEvent(e, ctx))
      .filter((t): t is string => t !== null);
    packMessages(blocks).forEach((text, i) => {
      state.outbox.push({ id: `${now.getTime()}-${i}`, text, createdAt: now.toISOString(), attempts: 0 });
    });

    // Snapshot and its alerts hit the disk together, before anything is sent
    saveState(state);
    delivered += await flushOutbox(state, deps);

    const memberProblem = state.health.members.consecutiveFailures > 0 ? state.health.members.lastProblem : null;
    const pendingProblem = pending?.problem ?? null;
    const status: PassStatus = !members.ok ? "failed" : memberProblem || pendingProblem ? "degraded" : "ok";

    const parts = [
      members.ok
        ? `members: ${members.items.length} read, ${members.complete ? "complete" : "NOT complete"}, ${members.pagesRead} page(s)`
        : `members: read failed`,
    ];
    if (memberProblem) parts.push(`problem: ${memberProblem.kind} (${memberProblem.detail})`);
    if (pending) {
      parts.push(
        pending.ok
          ? `pending: ${pending.items.length} (variant ${pending.variant})`
          : `pending: unavailable, ${pending.problem?.kind} (${pending.problem?.detail})`
      );
    }
    parts.push(`events: ${describeEvents(out.events)}`);
    parts.push(`telegram: ${deps.send ? "" : "not configured, "}delivered ${delivered}, queued ${state.outbox.length}`);
    const detail = parts.join("; ");
    deps.log(`${status}: ${detail}`);

    return {
      status,
      events: out.events,
      snapshot: buildSnapshot(state, now),
      delivered,
      queued: state.outbox.length,
      detail,
    };
  } finally {
    release();
  }
}

/** Move the current state aside so the next pass takes a fresh baseline. Returns the archive path, if any. */
export function archiveState(group: string, now: Date): string | null {
  const path = statePath(group);
  let archived: string | null = null;
  if (existsSync(path)) {
    archived = `${path}.old-${now.toISOString().replace(/[:.]/g, "-")}`;
    renameSync(path, archived);
  }
  for (const extra of [`${path}.bak`, `${path}.corrupt-alerted`]) {
    if (existsSync(extra)) renameSync(extra, `${extra}.old`);
  }
  return archived;
}

/** Per-group tier configuration, if the user created one. */
export function loadTierConfig(group: string): TierConfig | null {
  const path = tierConfigPath(group);
  if (!existsSync(path)) return null;
  const data = JSON.parse(readFileSync(path, "utf-8")) as { tier?: TierConfig };
  if (!data.tier || typeof data.tier.field !== "string" || !data.tier.field) {
    throw new Error(`Invalid tier config (needs tier.field): ${path}`);
  }
  return data.tier;
}

const LOG_MAX_BYTES = 2 * 1024 * 1024;

/** Logger that appends timestamped lines to the group's log file, rotating at 2 MB. */
export function createFileLogger(group: string, echo?: (line: string) => void): (message: string) => void {
  const path = logPath(group);
  return (message: string) => {
    const line = `${new Date().toISOString()} ${message}`;
    try {
      const dir = dirname(path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (existsSync(path) && statSync(path).size > LOG_MAX_BYTES) renameSync(path, `${path}.1`);
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
    } catch {
      // Logging must never break a pass
    }
    echo?.(line);
  };
}
