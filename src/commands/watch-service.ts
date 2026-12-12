import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDataDir } from "../core/config.js";
import { parseInterval } from "../core/interval.js";
import {
  buildLaunchAgentPlist,
  launchAgentCommand,
  launchAgentLabel,
  launchAgentPath,
  launchdLogPath,
  type LaunchAgentOptions,
} from "../core/launchd.js";
import { loadTelegramConfig } from "../core/telegram.js";
import { logPath } from "../core/watch-state.js";

interface ServiceOptions {
  group: string;
  interval: string;
  lang?: string;
  dailySummary?: string;
  pending: boolean;
}

function agentOptions(opts: ServiceOptions): LaunchAgentOptions {
  const extraArgs: string[] = [];
  if (opts.lang) extraArgs.push("--lang", opts.lang);
  if (opts.dailySummary !== undefined) extraArgs.push("--daily-summary", opts.dailySummary);
  if (!opts.pending) extraArgs.push("--no-pending");
  return {
    group: opts.group,
    intervalSeconds: parseInterval(opts.interval) / 1000,
    nodePath: process.execPath,
    cliPath: fileURLToPath(new URL("../cli.js", import.meta.url)),
    homeDir: homedir(),
    dataDir: getDataDir(),
    exportDataDir: Boolean(process.env.SKOOL_CLI_DATA_DIR),
    extraArgs,
  };
}

function launchctl(args: string[], tolerateFailure = false): boolean {
  try {
    execFileSync("launchctl", args, { stdio: tolerateFailure ? "ignore" : "inherit" });
    return true;
  } catch (error) {
    if (tolerateFailure) return false;
    throw error;
  }
}

function requireMac(action: string): void {
  if (process.platform !== "darwin") {
    console.error(`"${action}" only works on macOS (launchd). Use "print" to see the LaunchAgent file.`);
    process.exit(1);
  }
}

/**
 * Installs the watcher as a per-user macOS LaunchAgent. Nothing here runs
 * unless the user invokes it: install is always an explicit command.
 */
export const watchServiceCommand = new Command("watch-service")
  .description("Run the watcher unattended on macOS (LaunchAgent): install, uninstall, status, print")
  .argument("<action>", "install | uninstall | status | print")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--interval <time>", "Time between passes (e.g. 5m, 15m)", "5m")
  .option("--lang <es|en>", "Language of Telegram alerts")
  .option("--daily-summary <hour>", "Daily summary after this local hour (0-23). Recommended: it tells you the watcher is alive")
  .option("--no-pending", "Do not read pending requests")
  .action((action: string, opts: ServiceOptions) => {
    const uid = process.getuid?.() ?? 0;
    const label = launchAgentLabel(opts.group);
    const domain = `gui/${uid}`;
    const plistPath = launchAgentPath(opts.group, homedir());

    let agent: LaunchAgentOptions;
    try {
      agent = agentOptions(opts);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }

    switch (action) {
      case "print": {
        console.log(buildLaunchAgentPlist(agent));
        return;
      }
      case "install": {
        requireMac(action);
        if (!existsSync(join(getDataDir(), "auth-state.json"))) {
          console.error("No saved Skool session. Run `skool login` first.");
          process.exit(1);
        }
        if (!loadTelegramConfig()) {
          console.error("Telegram is not configured, so the agent could not alert you. Run `skool watch --setup-telegram` first.");
          process.exit(1);
        }
        if (process.env.SKOOL_TELEGRAM_BOT_TOKEN) {
          console.log("Note: Telegram is configured through environment variables, which launchd does not see.");
          console.log("      Run `skool watch --setup-telegram` so the agent can read it from disk.\n");
        }
        mkdirSync(dirname(plistPath), { recursive: true });
        mkdirSync(join(agent.dataDir, "logs"), { recursive: true, mode: 0o700 });
        writeFileSync(plistPath, buildLaunchAgentPlist(agent), { mode: 0o644 });
        // Replace a previous copy, then load. RunAtLoad starts the first pass at once.
        launchctl(["bootout", `${domain}/${label}`], true);
        launchctl(["bootstrap", domain, plistPath]);
        console.log(`Installed and started: ${label}`);
        console.log(`  runs: ${launchAgentCommand(agent).join(" ")}`);
        console.log(`  every: ${agent.intervalSeconds / 60} minute(s), also at login`);
        console.log(`  watcher log: ${logPath(opts.group)}`);
        console.log(`  crash log:   ${launchdLogPath(opts.group, agent.dataDir)}`);
        console.log(`  file: ${plistPath}`);
        console.log("\nIt only runs while this Mac is on, awake and logged in.");
        console.log(`Check it any time: skool watch-service status -g ${opts.group}`);
        return;
      }
      case "uninstall": {
        requireMac(action);
        const wasLoaded = launchctl(["bootout", `${domain}/${label}`], true);
        if (existsSync(plistPath)) unlinkSync(plistPath);
        console.log(wasLoaded ? `Stopped and removed: ${label}` : `Removed (it was not running): ${label}`);
        console.log("Watcher state and logs were kept.");
        return;
      }
      case "status": {
        requireMac(action);
        console.log(`File: ${plistPath} (${existsSync(plistPath) ? "present" : "missing"})`);
        const loaded = launchctl(["print", `${domain}/${label}`], true);
        console.log(`Loaded in launchd: ${loaded ? "yes" : "no"}`);
        console.log(`Watcher log: ${logPath(opts.group)}`);
        console.log(`For the last result: skool watch-status -g ${opts.group}`);
        process.exit(loaded ? 0 : 1);
        return;
      }
      default:
        console.error(`Unknown action "${action}". Use install, uninstall, status or print.`);
        process.exit(1);
    }
  });
