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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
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
import { escapeHtml, formatEvent, packMessages, stripHtml, type WatchLang } from "./watch-messages.js";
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

/** `permanent`: Telegram will never accept this particular text (not a network or account problem) */
export type TelegramSender = (text: string) => Promise<{ success: boolean; message: string; permanent?: boolean }>;

export interface RunnerDeps {
  fetchPage: PageFetcher;
  checkSession: SessionChecker;
  getSessionInfo: () => SessionInfo;
  /** null when Telegram is not configured */
  send: TelegramSender | null;
  now: () => Date;
  log: (message: string) => void;
  /**
   * Without Telegram: print alerts and consider them delivered. Only for a
   * person watching a terminal. When false (unattended), alerts stay
   * queued until Telegram is configured.
   */
  printWhenNoTelegram?: boolean;
  /** Where alert texts go when printing */
  print?: (text: string) => void;
  pageDelayMs?: number;
}

export interface RunnerOptions {
  group: string;
  /** Read pending requests too (needs owner/admin session) */
  watchPending: boolean;
  /**
   * Track and announce joins, departures and tier changes. false =
   * pending requests only: the member list is read (it is needed to
   * recognise the pending tab) but never diffed, so this mode cannot
   * swallow member events that a full watcher on the same group should
   * announce.
   */
  notifyMembers: boolean;
  lang: WatchLang;
  tier: TierConfig | null;
  pass: Partial<PassOptions>;
  /** Archive the saved state and start from a fresh snapshot (done under the lock) */
  rebaseline?: boolean;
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
/** Attempts (two per pass) before a message refused by Telegram itself is dropped */
const POISON_ATTEMPTS = 3;
const DIRECT_ALERT_REPEAT_MS = 6 * 3_600_000;

function localDateHour(d: Date): { localDate: string; localHour: number } {
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    localDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    localHour: d.getHours(),
  };
}

/** The state could not be written after an alert was sent: stop before sending more. */
export class StateSaveError extends Error {
  constructor(cause: unknown) {
    super(`Could not save the watcher state: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "StateSaveError";
  }
}

function saveOrThrow(state: WatchState): void {
  try {
    saveState(state);
  } catch (error) {
    throw new StateSaveError(error);
  }
}

/**
 * Deliver queued alerts in order. Stops at the first failure so order is
 * kept. Messages are only given up on after a failed attempt, never just
 * because time passed while the machine was off.
 */
async function flushOutbox(state: WatchState, deps: RunnerDeps): Promise<number> {
  let delivered = 0;
  let failed = false;

  if (!deps.send && !deps.printWhenNoTelegram) {
    if (state.outbox.length > 0) {
      deps.log(`telegram: not configured, ${state.outbox.length} alert(s) waiting. Run: skool watch --setup-telegram`);
    }
    failed = true;
  }

  while (!failed && state.outbox.length > 0) {
    const msg = state.outbox[0];
    if (!deps.send) {
      (deps.print ?? console.log)(`\n${stripHtml(msg.text)}\n`);
    } else {
      const result = await deps.send(msg.text);
      if (!result.success) {
        msg.attempts += 1;
        deps.log(`telegram: delivery failed (attempt ${msg.attempts}): ${result.message}`);
        if (result.permanent && msg.attempts >= POISON_ATTEMPTS) {
          // One message Telegram refuses for good must not hold back every alert behind it
          deps.log("telegram: gave up on one alert that Telegram refuses, so the ones behind it can go out");
          state.outbox.shift();
          saveOrThrow(state);
          continue;
        }
        failed = true;
        break;
      }
    }
    state.outbox.shift();
    delivered += 1;
    // Save after every delivery: a crash here repeats at most one alert.
    // If the save itself fails, stop: sending on would repeat alerts forever.
    saveOrThrow(state);
  }

  if (failed && state.outbox.length > 0) {
    const now = deps.now().getTime();
    const before = state.outbox.length;
    state.outbox = state.outbox.filter(
      (m) => m.attempts === 0 || now - Date.parse(m.createdAt) < OUTBOX_MAX_AGE_MS
    );
    const expired = before - state.outbox.length;
    if (expired > 0) deps.log(`outbox: gave up on ${expired} alert(s) that failed to send for over 7 days`);
    if (state.outbox.length > OUTBOX_MAX) {
      deps.log(`outbox: over ${OUTBOX_MAX} alerts waiting, dropped the ${state.outbox.length - OUTBOX_MAX} oldest`);
      state.outbox = state.outbox.slice(-OUTBOX_MAX);
    }
    saveOrThrow(state);
  }
  return delivered;
}

// ------------------------------------------------------------------
// Direct alerts: for failures that cannot go through the state file
// ------------------------------------------------------------------

function alertMarkers(group: string, key: string): string[] {
  const safe = group.replace(/[^a-zA-Z0-9._-]/g, "_");
  return [`${statePath(group)}.alert-${key}`, join(tmpdir(), `skool-cli-watch-${safe}.alert-${key}`)];
}

/**
 * Tell the user about a failure that prevents normal operation (damaged
 * state, disk full, crash, bad config). Sent straight to Telegram, at most
 * once every 6 hours per kind, remembered in a small marker file that does
 * not depend on the state. Never throws.
 */
export async function sendDirectAlert(
  group: string,
  key: string,
  text: string,
  deps: Pick<RunnerDeps, "send" | "now" | "log">
): Promise<void> {
  try {
    if (!deps.send) return;
    const now = deps.now().getTime();
    for (const marker of alertMarkers(group, key)) {
      try {
        const last = Date.parse(readFileSync(marker, "utf-8").trim());
        if (now - last >= 0 && now - last < DIRECT_ALERT_REPEAT_MS) return;
      } catch {
        // No marker here
      }
    }
    const sent = await deps.send(text);
    if (!sent.success) {
      deps.log(`telegram: direct alert "${key}" failed: ${sent.message}`);
      return;
    }
    for (const marker of alertMarkers(group, key)) {
      try {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, new Date(now).toISOString(), { mode: 0o600 });
        return;
      } catch {
        // Try the next location (e.g. the data disk is full)
      }
    }
  } catch (error) {
    deps.log(`direct alert "${key}" could not be sent: ${(error as Error).message}`);
  }
}

/** Forget that a direct alert was sent, so the next occurrence alerts again. */
export function clearDirectAlert(group: string, key: string): void {
  for (const marker of alertMarkers(group, key)) {
    try {
      unlinkSync(marker);
    } catch {
      // Not there
    }
  }
}

/** Text of a direct alert, in the user's language. */
export function directAlertText(
  group: string,
  lang: WatchLang,
  kind: "corrupt" | "unexpected" | "config" | "timeout",
  detail = ""
): string {
  const g = escapeHtml(group);
  const d = escapeHtml(detail.split("\n")[0].slice(0, 300));
  const es = lang === "es";
  switch (kind) {
    case "corrupt":
      return es
        ? `⚠️ <b>El vigía de ${g} está detenido</b>\nSu archivo de estado está dañado y no se puede leer.\nCorre en tu Mac: skool watch -g ${g} --once --rebaseline`
        : `⚠️ <b>The watcher for ${g} is stopped</b>\nIts state file is damaged.\nRun: skool watch -g ${g} --once --rebaseline`;
    case "config":
      return es
        ? `⚠️ <b>El vigía de ${g} no arranca</b>\nSu configuración tiene un error: ${d}`
        : `⚠️ <b>The watcher for ${g} cannot start</b>\nIts configuration has an error: ${d}`;
    case "timeout":
      return es
        ? `⚠️ <b>El vigía de ${g} se quedó colgado</b>\nUna pasada tardó demasiado y se canceló. ${d}`
        : `⚠️ <b>The watcher for ${g} hung</b>\nA pass took too long and was cancelled. ${d}`;
    case "unexpected":
      return es
        ? `⚠️ <b>El vigía de ${g} falló con un error inesperado</b>\n${d}\nDetalle en el registro: ~/.skool-cli/logs/`
        : `⚠️ <b>The watcher for ${g} hit an unexpected error</b>\n${d}\nDetails in the log: ~/.skool-cli/logs/`;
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
    deps.log(
      options.rebaseline
        ? "skipped: another pass for this group is still running; nothing was rebaselined, try again"
        : "skipped: another pass for this group is still running"
    );
    return { status: "locked", events: [], snapshot: null, delivered: 0, queued: 0, detail: "locked" };
  }

  try {
    let state: WatchState;
    try {
      if (options.rebaseline) {
        // Alerts still waiting belong to the user, not to the old snapshot
        let carried: WatchState["outbox"] = [];
        try {
          carried = loadState(group)?.outbox ?? [];
        } catch {
          // Damaged state: nothing to carry over
        }
        const archived = archiveState(group, deps.now());
        deps.log(archived ? `rebaseline: previous state moved to ${archived}` : "rebaseline: no previous state");
        state = newWatchState(group, deps.now());
        state.outbox = carried;
      } else {
        state = loadState(group) ?? newWatchState(group, deps.now());
      }
      clearDirectAlert(group, "corrupt");
    } catch (error) {
      if (error instanceof CorruptStateError) {
        deps.log(`state: ${error.message}`);
        await sendDirectAlert(group, "corrupt", directAlertText(group, options.lang, "corrupt"), deps);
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
      {
        now,
        members,
        membersHealthOnly: !options.notifyMembers,
        pending,
        pendingWatched: options.watchPending,
        sessionExpiresAt: deps.getSessionInfo().expiresAt,
        ...localDateHour(now),
      },
      options.pass
    );
    state = out.state;
    if (!options.notifyMembers && members.groupName) state.groupName = members.groupName;

    const ctx = { group: state.groupName ?? group, lang: options.lang, now };
    const blocks = out.events
      .map((e) => formatEvent(e, ctx))
      .filter((t): t is string => t !== null);
    packMessages(blocks).forEach((text, i) => {
      state.outbox.push({ id: `${now.getTime()}-${i}`, text, createdAt: now.toISOString(), attempts: 0 });
    });

    // Snapshot and its alerts hit the disk together, before anything is sent
    saveOrThrow(state);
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
    parts.push(
      `telegram: ${deps.send ? "" : "not configured, "}${deps.send ? "delivered" : "printed"} ${delivered}, queued ${state.outbox.length}`
    );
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
  if (existsSync(`${path}.bak`)) renameSync(`${path}.bak`, `${path}.bak.old`);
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
  return createLogger(logPath(group), echo);
}

/** A logger that appends to any file (rotated at 2 MB). Never throws. */
export function createLogger(path: string, echo?: (line: string) => void): (message: string) => void {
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
