import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import { loadTelegramConfig, sendTelegramMessage } from "../core/telegram.js";
import { parseInterval } from "../core/interval.js";
import {
  clearDirectAlert,
  createFileLogger,
  directAlertText,
  loadTierConfig,
  runPass,
  sendDirectAlert,
  type PassReport,
} from "../core/watch-runner.js";
import { SNAPSHOT_SCHEMA_VERSION } from "../core/watch-engine.js";
import type { WatchLang } from "../core/watch-messages.js";
import { logPath } from "../core/watch-state.js";
import { setupTelegramInteractive } from "./telegram-setup.js";

export interface WatchCliOptions {
  group?: string;
  interval: string;
  once?: boolean;
  lang?: string;
  confirmPasses?: string;
  failThreshold?: string;
  dailySummary?: string;
  json?: boolean;
  rebaseline?: boolean;
  setupTelegram?: boolean;
}

export interface WatchMode {
  /** Read pending requests (needs owner/admin session) */
  watchPending: boolean;
  /** Announce joins, departures and tier changes */
  notifyMembers: boolean;
}

/** A single pass may never outlive this: launchd will not start the next one while it hangs */
const PASS_WATCHDOG_MS = 8 * 60 * 1000;

function intOption(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}.`);
  }
  return n;
}

function exitCode(report: PassReport): number {
  return report.status === "failed" || report.status === "state_error" ? 2 : 0;
}

/** Shared implementation of `watch`, `watch-members` and `watch-pending`. */
export async function runWatchCommand(opts: WatchCliOptions, mode: WatchMode): Promise<void> {
  if (opts.setupTelegram) {
    await setupTelegramInteractive();
    return;
  }
  if (!opts.group) {
    console.error("Group is required. Use -g <slug> or set SKOOL_GROUP env var.");
    process.exit(1);
  }
  const group = opts.group;

  const lang: WatchLang = (opts.lang ?? process.env.SKOOL_WATCH_LANG) === "es" ? "es" : "en";
  // With --json, stdout carries only JSON: human lines go to stderr
  const echo = opts.json ? (line: string) => console.error(line) : (line: string) => console.log(line);
  const log = createFileLogger(group, echo);
  const telegram = loadTelegramConfig();
  const send = telegram ? (text: string) => sendTelegramMessage(text, telegram) : null;
  const alertDeps = { send, now: () => new Date(), log };

  let interval: number;
  let confirmPasses: number | undefined;
  let failThreshold: number | undefined;
  let dailySummaryHour: number | undefined;
  let tier;
  try {
    interval = parseInterval(opts.interval);
    confirmPasses = intOption(opts.confirmPasses, "--confirm-passes", 2, 20);
    failThreshold = intOption(opts.failThreshold, "--fail-threshold", 1, 100);
    dailySummaryHour = intOption(opts.dailySummary, "--daily-summary", 0, 23);
    if (opts.lang !== undefined && opts.lang !== "es" && opts.lang !== "en") {
      throw new Error("--lang must be es or en.");
    }
    tier = loadTierConfig(group);
  } catch (error) {
    // Unattended, a bad option or config file would otherwise fail every
    // five minutes with nobody watching: leave a trace and say so
    const message = (error as Error).message;
    console.error(message);
    if (opts.once && !process.stdout.isTTY) {
      log(`failed: configuration error: ${message}`);
      await sendDirectAlert(group, "config", directAlertText(group, lang, "config", message), alertDeps);
    }
    process.exit(1);
  }

  if (!telegram) {
    log("telegram: not configured. Run: skool watch --setup-telegram");
  }
  // A person at a terminal can read alerts on screen; unattended, they wait for Telegram
  const printWhenNoTelegram = !telegram && Boolean(process.stdout.isTTY) && !opts.json;

  const client = new SkoolClient();
  let rebaseline = Boolean(opts.rebaseline);
  const passOnce = async (): Promise<PassReport> => {
    const watchdog = setTimeout(() => {
      log(`failed: pass exceeded ${PASS_WATCHDOG_MS / 60000} minutes, exiting`);
      void sendDirectAlert(group, "timeout", directAlertText(group, lang, "timeout"), alertDeps).finally(() =>
        process.exit(3)
      );
      // Whatever happens to that alert, do not outlive it by long
      setTimeout(() => process.exit(3), 20_000);
    }, PASS_WATCHDOG_MS);
    try {
      const report = await runPass(
        {
          fetchPage: (url) => client.fetchPageData(url),
          checkSession: () => client.checkSessionStatus(),
          getSessionInfo: () => client.getSessionInfo(),
          send,
          now: () => new Date(),
          log,
          printWhenNoTelegram,
          print: (text) => echo(text),
        },
        {
          group,
          watchPending: mode.watchPending,
          notifyMembers: mode.notifyMembers,
          lang,
          tier,
          rebaseline,
          pass: {
            ...(confirmPasses !== undefined ? { confirmPasses } : {}),
            ...(failThreshold !== undefined ? { failThreshold } : {}),
            dailySummaryHour: dailySummaryHour ?? null,
          },
        }
      );
      if (report.status !== "locked") rebaseline = false;
      if (report.status !== "locked" && report.status !== "state_error") {
        clearDirectAlert(group, "unexpected");
        clearDirectAlert(group, "config");
        clearDirectAlert(group, "timeout");
      }
      return report;
    } catch (error) {
      // Unexpected (a bug, a full disk): leave a trace and tell the user,
      // because nothing was saved that could count this as a failed pass
      const message = (error as Error).stack ?? String(error);
      log(`failed: unexpected error: ${message}`);
      await sendDirectAlert(
        group,
        "unexpected",
        directAlertText(group, lang, "unexpected", (error as Error).message ?? String(error)),
        alertDeps
      );
      return { status: "failed", events: [], snapshot: null, delivered: 0, queued: 0, detail: message };
    } finally {
      // The browser is only opened to refresh the firewall token: never keep
      // it around. The watchdog stays armed until it is really closed.
      await client.close();
      clearTimeout(watchdog);
    }
  };

  const toJson = (report: PassReport, pretty: boolean): string => {
    const doc = report.snapshot
      ? { ...report.snapshot, status: report.status, events: report.events }
      : { schemaVersion: SNAPSHOT_SCHEMA_VERSION, group, status: report.status, detail: report.detail, events: [] };
    return JSON.stringify(doc, null, pretty ? 2 : undefined);
  };

  if (opts.once) {
    const report = await passOnce();
    let code = exitCode(report);
    if (opts.rebaseline && report.status === "locked") {
      console.error("Another pass is running, so nothing was rebaselined. Try again in a minute.");
      code = 2;
    }
    if (opts.json) {
      // Exit only after the pipe has taken the whole document: exiting right
      // after a write truncates large outputs at the pipe buffer
      await new Promise<void>((resolve) => process.stdout.write(`${toJson(report, true)}\n`, () => resolve()));
    }
    process.exit(code);
  }

  log(`watching ${group} every ${Math.round(interval / 60000)}m (log: ${logPath(group)}). Ctrl+C to stop.`);
  let stopping = false;
  let wake: (() => void) | null = null;
  const stop = () => {
    stopping = true;
    wake?.();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    const report = await passOnce();
    if (opts.json) process.stdout.write(`${toJson(report, false)}\n`);
    if (stopping) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, interval);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  log("stopped");
  process.exit(0);
}

/** Options shared by the three watch commands. */
export function addWatchOptions(cmd: Command): Command {
  return cmd
    .option("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
    .option("--interval <time>", "Time between passes when looping (e.g. 5m, 1h)", "5m")
    .option("--once", "Run a single pass and exit (for launchd or cron)")
    .option("--lang <es|en>", "Language of Telegram alerts (default: SKOOL_WATCH_LANG or en)")
    .option("--confirm-passes <n>", "Complete reads a member must be missing from before a departure is announced (default 2)")
    .option("--fail-threshold <n>", "Failed passes in a row before alerting (default 3)")
    .option("--daily-summary <hour>", "Send a daily summary after this local hour (0-23); doubles as a heartbeat")
    .option("--rebaseline", "Archive the saved state and start from a fresh snapshot")
    .option("--setup-telegram", "Configure the Telegram bot interactively")
    .option("--json", "Print the snapshot and events as JSON (logs go to stderr)");
}

export const watchCommand = addWatchOptions(
  new Command("watch")
    .description(
      "Watch a group and alert via Telegram: pending requests, members who join, members who leave. Read-only."
    )
    .option("--no-pending", "Do not read pending requests (use when the account is not an admin)")
).action(async (opts: WatchCliOptions & { pending: boolean }) => {
  await runWatchCommand(opts, { watchPending: opts.pending, notifyMembers: true });
});
