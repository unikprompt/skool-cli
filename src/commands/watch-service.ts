import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
  commandFileWarnings,
  plistProgramPaths,
  runnableProblem,
  stableNodePath,
  type LaunchAgentOptions,
} from "../core/launchd.js";
import { hasTelegramConfigOnDisk } from "../core/telegram.js";
import { CorruptStateError, loadState, logPath } from "../core/watch-state.js";

interface ServiceOptions {
  group: string;
  interval: string;
  lang?: string;
  dailySummary?: string;
  pending: boolean;
}

/** Build the agent definition. Validates here: a bad value would otherwise fail unattended on every run. */
export function agentOptions(opts: ServiceOptions): LaunchAgentOptions {
  const extraArgs: string[] = [];
  if (opts.lang !== undefined) {
    if (opts.lang !== "es" && opts.lang !== "en") throw new Error("--lang must be es or en.");
    extraArgs.push("--lang", opts.lang);
  }
  if (opts.dailySummary !== undefined) {
    const hour = Number(opts.dailySummary);
    if (!/^\d{1,2}$/.test(opts.dailySummary) || hour > 23) {
      throw new Error("--daily-summary must be a whole hour between 0 and 23.");
    }
    extraArgs.push("--daily-summary", String(hour));
  }
  if (!opts.pending) extraArgs.push("--no-pending");
  return {
    group: opts.group,
    intervalSeconds: parseInterval(opts.interval) / 1000,
    nodePath: stableNodePath(process.execPath, process.env.PATH),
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
        // The agent does not inherit this shell's environment: only a config on disk counts
        if (!hasTelegramConfigOnDisk()) {
          console.error("Telegram is not configured on disk, so the agent could not alert you.");
          console.error("Run `skool watch --setup-telegram` first (environment variables are not visible to launchd).");
          process.exit(1);
        }
        mkdirSync(dirname(plistPath), { recursive: true });
        mkdirSync(join(agent.dataDir, "logs"), { recursive: true, mode: 0o700 });
        writeFileSync(plistPath, buildLaunchAgentPlist(agent), { mode: 0o644 });
        // Replace a previous copy, then load. RunAtLoad starts the first pass at once.
        launchctl(["bootout", `${domain}/${label}`], true);
        // Right after a bootout, launchd may still be tearing the old job down
        let loaded = false;
        for (let attempt = 1; attempt <= 5 && !loaded; attempt++) {
          loaded = launchctl(["bootstrap", domain, plistPath], true);
          if (!loaded) execFileSync("sleep", ["1"]);
        }
        if (!loaded) {
          console.error(`The file was written but launchd refused to load it: ${plistPath}`);
          console.error(`Try: launchctl bootstrap ${domain} "${plistPath}"`);
          process.exit(1);
        }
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
        // "Loaded" says nothing about whether it can still run: check what it would execute
        let runnable = existsSync(plistPath);
        if (existsSync(plistPath)) {
          const paths = plistProgramPaths(readFileSync(plistPath, "utf-8"));
          paths.forEach((path, index) => {
            const problem = runnableProblem(path);
            // The first path is Node itself and must be executable; the script it is given only has to exist
            const broken = problem === "missing" || (index === 0 && problem === "not_executable");
            if (broken) runnable = false;
            console.log(`  ${broken ? (problem === "missing" ? "MISSING" : "NO EXEC") : "ok     "} ${path}`);
          });
          if (!runnable) console.log(`A path it runs is gone or cannot run (Node or skool-cli was moved or upgraded). Run install again.`);
        }
        // The commands themselves: a build can leave them without permission to execute
        const warnings = commandFileWarnings(fileURLToPath(new URL("../cli.js", import.meta.url)));
        for (const warning of warnings) console.log(`WARNING: ${warning}`);
        // And whether it actually has been running
        let recent = false;
        try {
          const last = loadState(opts.group)?.lastRunAt ?? null;
          const minutes = last ? Math.round((Date.now() - Date.parse(last)) / 60000) : null;
          recent = minutes !== null && minutes <= 30;
          console.log(`Last pass: ${last ? `${last} (${minutes} min ago)` : "never"}${last && !recent ? "  <- not running?" : ""}`);
        } catch (error) {
          if (!(error instanceof CorruptStateError)) throw error;
          console.log("Last pass: unknown (state file damaged)");
        }
        console.log(`Watcher log: ${logPath(opts.group)}`);
        console.log(`Crash log:   ${launchdLogPath(opts.group, getDataDir())}`);
        console.log(`For the last result: skool watch-status -g ${opts.group}`);
        process.exit(loaded && runnable && warnings.length === 0 ? 0 : 1);
        return;
      }
      default:
        console.error(`Unknown action "${action}". Use install, uninstall, status or print.`);
        process.exit(1);
    }
  });
