/**
 * macOS LaunchAgent for the group watcher.
 *
 * launchd runs one pass (`skool watch --once`) every N seconds. That is
 * sturdier than a process that loops forever: nothing to leak, nothing to
 * hang across a sleep, and a crashed pass is simply followed by the next.
 */

import { join } from "node:path";

export interface LaunchAgentOptions {
  group: string;
  /** Seconds between passes */
  intervalSeconds: number;
  /** Absolute path to the node binary */
  nodePath: string;
  /** Absolute path to skool-cli's dist/cli.js */
  cliPath: string;
  homeDir: string;
  /** skool-cli data directory (logs go in its logs/ folder) */
  dataDir: string;
  /** Set SKOOL_CLI_DATA_DIR in the agent (only when the user overrides the default) */
  exportDataDir?: boolean;
  /** Extra arguments for `skool watch` (e.g. ["--lang", "es"]) */
  extraArgs?: string[];
}

function safe(group: string): string {
  return group.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function launchAgentLabel(group: string): string {
  return `com.skool-cli.watch.${safe(group)}`;
}

export function launchAgentPath(group: string, homeDir: string): string {
  return join(homeDir, "Library", "LaunchAgents", `${launchAgentLabel(group)}.plist`);
}

/** Where launchd sends the agent's raw stdout/stderr (crashes, stack traces). */
export function launchdLogPath(group: string, dataDir: string): string {
  return join(dataDir, "logs", `watch-${safe(group)}.launchd.log`);
}

function xml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The exact command launchd will run, as an argument list. */
export function launchAgentCommand(opts: LaunchAgentOptions): string[] {
  return [opts.nodePath, opts.cliPath, "watch", "-g", opts.group, "--once", ...(opts.extraArgs ?? [])];
}

/** Build the LaunchAgent property list. No secrets are written into it. */
export function buildLaunchAgentPlist(opts: LaunchAgentOptions): string {
  const args = launchAgentCommand(opts)
    .map((a) => `    <string>${xml(a)}</string>`)
    .join("\n");
  const log = launchdLogPath(opts.group, opts.dataDir);
  const nodeDir = opts.nodePath.slice(0, opts.nodePath.lastIndexOf("/")) || "/usr/local/bin";
  const path = [...new Set([nodeDir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  const env: [string, string][] = [
    ["PATH", path],
    ["HOME", opts.homeDir],
    ["SKOOL_CLI_NO_UPDATE_CHECK", "true"],
  ];
  if (opts.exportDataDir) env.push(["SKOOL_CLI_DATA_DIR", opts.dataDir]);
  const envXml = env
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(launchAgentLabel(opts.group))}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartInterval</key>
  <integer>${Math.max(60, Math.round(opts.intervalSeconds))}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>WorkingDirectory</key>
  <string>${xml(opts.homeDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}
