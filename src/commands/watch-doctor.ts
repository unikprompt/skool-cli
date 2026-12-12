import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { SkoolClient } from "../core/skool-client.js";
import { readMembers, readPending } from "../core/group-reader.js";
import { probeUsers, probeValues, tierCandidates, type ProbeField } from "../core/skool-pages.js";
import { loadTierConfig } from "../core/watch-runner.js";
import { CorruptStateError, loadState, logPath, tierConfigPath } from "../core/watch-state.js";
import { loadTelegramConfig, sendTelegramMessage } from "../core/telegram.js";
import { commandFileWarnings, launchAgentLabel, launchAgentPath, plistProgramPaths, runnableProblem } from "../core/launchd.js";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

function countBy<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function fmtCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  return entries.length ? entries.map(([k, n]) => `${k}=${n}`).join(", ") : "none";
}

function printFields(title: string, fields: ProbeField[], total: number): void {
  console.log(`\n${title} (${total} object(s)); field names and shapes only, no values`);
  if (fields.length === 0) {
    console.log("  (nothing to describe)");
    return;
  }
  for (const f of fields) {
    console.log(`  ${f.path}  present ${f.present}/${total}  distinct ${f.distinct}  [${f.shapes.join(", ")}]`);
  }
}

/** Skool's declared totals, in words. The member total does not count the admins. */
function describeTotal(total: number | null, admins: number | null): string {
  if (total === null) return admins === null ? "none on the page" : `no member total; ${admins} admin(s)`;
  return admins === null ? `${total}` : `${total} member(s) besides ${admins} admin(s)`;
}

/** Describe page-level keys: names and types, plus the value of plain numbers and booleans. */
function describeKeys(obj: unknown): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  return Object.entries(obj as Record<string, unknown>).map(([k, v]) => {
    if (typeof v === "number" || typeof v === "boolean") return `${k}=${String(v)}`;
    if (Array.isArray(v)) return `${k}: array(${v.length})`;
    return `${k}: ${v === null ? "null" : typeof v}`;
  });
}

/**
 * Live, read-only check of everything the watcher depends on. Prints
 * counts and structure, never names, so its output is safe to share.
 */
export const watchDoctorCommand = new Command("watch-doctor")
  .description("Check that a group can be watched: session, full member read, pending tab, Telegram. Prints counts only.")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--probe", "Describe the fields Skool exposes per member (names and shapes, no values), to locate the tier field")
  .option("--values <path>", "Print the distinct VALUES of one member field (e.g. member.role). Shows real data: use on non-personal fields")
  .option("--test-telegram", "Send a test message to Telegram")
  .option("--json", "Output as JSON")
  .action(async (opts: { group: string; probe?: boolean; values?: string; testTelegram?: boolean; json?: boolean }) => {
    const group = opts.group;
    const client = new SkoolClient();
    const report: Record<string, unknown> = { group };
    const problems: string[] = [];
    const out = (line: string) => {
      if (!opts.json) console.log(line);
    };

    try {
      // Session
      const info = client.getSessionInfo();
      const accepted = await client.checkSessionStatus();
      const daysLeft = info.expiresAt ? Math.floor((info.expiresAt.getTime() - Date.now()) / 86_400_000) : null;
      report.session = {
        saved: info.hasAuthCookie,
        expiresAt: info.expiresAt?.toISOString() ?? null,
        daysLeft,
        acceptedBySkool: accepted,
      };
      out(`Skool watcher check: ${group}\n`);
      out("Session");
      out(`  saved on this machine: ${info.hasAuthCookie ? "yes" : "NO (run: skool login)"}`);
      out(`  expires: ${info.expiresAt ? `${info.expiresAt.toISOString().slice(0, 10)} (${daysLeft} day(s) left)` : "unknown"}`);
      out(`  accepted by Skool: ${accepted}`);
      if (!info.hasAuthCookie) problems.push("no saved session: run `skool login`");
      else if (accepted === "expired") problems.push("session expired: run `skool login`");

      // Members
      let tier = null;
      try {
        tier = loadTierConfig(group);
      } catch (error) {
        problems.push((error as Error).message);
      }
      const members = await readMembers((url) => client.fetchPageData(url), group, {
        tier,
        checkSession: () => client.checkSessionStatus(),
      });
      const withTier = members.items.filter((m) => m.tier !== null).length;
      report.members = {
        ok: members.ok,
        complete: members.complete,
        count: members.items.length,
        pagesRead: members.pagesRead,
        declaredTotal: members.declaredTotal,
        declaredAdmins: members.declaredAdmins ?? null,
        stopReason: members.ended ?? null,
        problem: members.problem,
        roles: countBy(members.items, (m) => m.role),
        withJoinDate: members.items.filter((m) => m.joinedAt).length,
        tierConfigured: tier !== null,
        withTier,
        tiers: tier ? countBy(members.items, (m) => m.tier ?? "unreadable") : null,
      };
      out("\nMembers");
      if (members.ok) {
        out(`  read: ok, ${members.complete ? "complete" : "NOT provably complete"}`);
        out(`  count: ${members.items.length} in ${members.pagesRead} page(s); stop reason: ${members.ended}`);
        out(`  Skool's own total: ${describeTotal(members.declaredTotal, members.declaredAdmins ?? null)}`);
        if (members.declaredTotal !== null && members.items.length > members.declaredTotal) {
          out("        (Skool's total leaves the admins out, so reading more people than it says is normal.");
          out("         The end of the list is proven by the empty page after the last one, not by this number.)");
        }
        out(`  roles: ${fmtCounts(countBy(members.items, (m) => m.role))}`);
        out(`  with join date: ${members.items.filter((m) => m.joinedAt).length}/${members.items.length}`);
        if (tier) {
          out(`  tier (field ${tier.field}): ${fmtCounts(countBy(members.items, (m) => m.tier ?? "unreadable"))}`);
        } else {
          out(`  tier: NOT AVAILABLE. No tier field is configured (${tierConfigPath(group)}).`);
          out("        Run with --probe to see which fields Skool exposes.");
        }
      } else {
        out("  read: FAILED");
      }
      if (members.problem) {
        out(`  problem: ${members.problem.kind}: ${members.problem.detail}`);
        problems.push(`members: ${members.problem.kind}`);
      }

      // Pending
      let pendingUsers: Record<string, unknown>[] = [];
      if (members.ok) {
        const pending = await readPending(
          (url) => client.fetchPageData(url),
          group,
          new Set(members.items.map((m) => m.id)),
          { checkSession: () => client.checkSessionStatus() }
        );
        pendingUsers = pending.rawUsers;
        report.pending = {
          ok: pending.ok,
          count: pending.items.length,
          variant: pending.variant,
          tried: pending.tried,
          withAnswers: pending.items.filter((p) => p.answers.length > 0).length,
          problem: pending.problem,
        };
        out("\nPending requests");
        out(`  URL variants tried: ${pending.tried.map((t) => `${t.variant} -> ${t.outcome}`).join("; ")}`);
        if (pending.ok) {
          out(`  count: ${pending.items.length} (with answers: ${pending.items.filter((p) => p.answers.length > 0).length})`);
          if (pending.items.length === 0) {
            out("  note: an empty list cannot prove the tab is being read. Confirm once with a real request.");
          }
        }
        if (pending.problem) {
          out(`  problem: ${pending.problem.kind}: ${pending.problem.detail}`);
          problems.push(`pending: ${pending.problem.kind}`);
        }
      }

      // Probe
      if (opts.probe && members.ok) {
        const memberFields = probeUsers(members.rawUsers);
        const pendingFields = probeUsers(pendingUsers);
        const first = await client.fetchPageData(`https://www.skool.com/${encodeURIComponent(group)}/-/members`);
        const root = first.ok ? first.data : {};
        const pageProps = ((root.props as Record<string, unknown> | undefined)?.pageProps ?? {}) as Record<string, unknown>;
        const groupMeta = (pageProps.currentGroup as Record<string, unknown> | undefined)?.metadata;
        const page = {
          route: typeof root.page === "string" ? root.page : null,
          pagePropsKeys: describeKeys(pageProps),
          groupMetadataKeys: describeKeys(typeof groupMeta === "string" ? safeParse(groupMeta) : groupMeta),
        };
        const candidates = tierCandidates(memberFields);
        report.probe = { page, memberFields, pendingFields, tierCandidates: candidates.map((f) => f.path) };
        out("\nPage");
        out(`  route: ${page.route}`);
        out(`  pageProps: ${page.pagePropsKeys.join(", ")}`);
        out(`  group metadata: ${page.groupMetadataKeys.join(", ") || "(none)"}`);
        if (!opts.json) {
          printFields("Member objects", memberFields, members.rawUsers.length);
          printFields("Pending request objects", pendingFields, pendingUsers.length);
        }
        out("\nFields that may carry tier or billing info:");
        out(candidates.length ? candidates.map((f) => `  ${f.path}`).join("\n") : "  none found by name. Skool may not expose the tier in this list.");
      }

      if (opts.values && members.ok) {
        const values = probeValues(members.rawUsers, opts.values);
        report.values = { path: opts.values, values };
        out(`\nValues of ${opts.values}`);
        for (const v of values) out(`  ${v.count} x ${v.value}`);
      }

      // Local state
      out("\nWatcher state");
      try {
        const state = loadState(group);
        if (state) {
          report.state = {
            baselinedAt: state.membersBaselinedAt,
            members: Object.keys(state.members).length,
            pending: Object.keys(state.pending).length,
            alertsQueued: state.outbox.length,
            lastRunAt: state.lastRunAt,
            consecutiveFailures: state.health.members.consecutiveFailures,
          };
          out(`  baseline: ${state.membersBaselinedAt ?? "not yet"}; tracking ${Object.keys(state.members).length} member(s), ${Object.keys(state.pending).length} pending`);
          out(`  last pass: ${state.lastRunAt ?? "never"}; failures in a row: ${state.health.members.consecutiveFailures}; alerts queued: ${state.outbox.length}`);
        } else {
          report.state = null;
          out("  none yet (the first pass takes the baseline)");
        }
      } catch (error) {
        if (!(error instanceof CorruptStateError)) throw error;
        report.state = { corrupt: true };
        out(`  DAMAGED: ${error.message}`);
        problems.push("state file damaged: run `skool watch --once --rebaseline`");
      }
      out(`  log: ${logPath(group)}`);

      // Telegram
      const telegram = loadTelegramConfig();
      report.telegram = { configured: telegram !== null };
      out("\nTelegram");
      out(`  configured: ${telegram ? "yes" : "NO (run: skool watch --setup-telegram)"}`);
      if (!telegram) problems.push("Telegram not configured");
      if (opts.testTelegram && telegram) {
        const sent = await sendTelegramMessage(`skool-cli: test alert for ${group}. Telegram works.`, telegram);
        (report.telegram as Record<string, unknown>).testSent = sent.success;
        out(`  test message: ${sent.success ? "sent" : `FAILED (${sent.message})`}`);
        if (!sent.success) problems.push("Telegram test failed");
      }

      // The commands themselves: a build can leave them without permission to execute
      const commandWarnings = commandFileWarnings(fileURLToPath(new URL("../cli.js", import.meta.url)));
      report.commandFiles = { notExecutable: commandWarnings.length };
      if (commandWarnings.length > 0) {
        out("\nProgram");
        for (const warning of commandWarnings) {
          out(`  BROKEN: ${warning}`);
          problems.push(warning);
        }
      }

      // LaunchAgent
      if (process.platform === "darwin") {
        const plist = launchAgentPath(group, homedir());
        let loaded = false;
        try {
          execFileSync("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/${launchAgentLabel(group)}`], { stdio: "ignore" });
          loaded = true;
        } catch {
          loaded = false;
        }
        // Node itself must be executable; the script it is given only has to exist
        const missing = existsSync(plist)
          ? plistProgramPaths(readFileSync(plist, "utf-8")).filter((p, index) => {
              const problem = runnableProblem(p);
              return problem === "missing" || (index === 0 && problem === "not_executable");
            })
          : [];
        report.launchAgent = { installed: existsSync(plist), loaded, missingPaths: missing.length };
        out("\nLaunchAgent");
        out(`  installed: ${existsSync(plist) ? "yes" : "no"}; loaded: ${loaded ? "yes" : "no"}`);
        if (missing.length > 0) {
          out(`  BROKEN: it runs a path that no longer exists or cannot run (${missing.join(", ")}). Run: skool watch-service install -g ${group}`);
          problems.push("LaunchAgent points at a path that is missing or cannot run: run `skool watch-service install` again");
        }
        if (!loaded) out(`  to run unattended: skool watch-service install -g ${group}`);
      }

      report.problems = problems;
      out(problems.length === 0 ? "\nResult: READY" : `\nResult: NOT READY\n${problems.map((p) => `  - ${p}`).join("\n")}`);
      if (opts.json) {
        // Wait for the pipe to take it all before exiting (large outputs get cut otherwise)
        await new Promise<void>((resolve) =>
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, () => resolve())
        );
      }
    } finally {
      await client.close();
    }
    process.exit(problems.length === 0 ? 0 : 2);
  });

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
