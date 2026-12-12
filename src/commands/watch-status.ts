import { Command } from "commander";
import { buildSnapshot } from "../core/watch-engine.js";
import { CorruptStateError, loadState, statePath } from "../core/watch-state.js";

/**
 * Prints what the watcher last saw, straight from its state file: no
 * network, no browser, instant. This is the stable interface for other
 * programs (see "Watcher JSON" in the README).
 */
export const watchStatusCommand = new Command("watch-status")
  .description("Show the watcher's last snapshot of a group (members, tiers, pending). Reads local state only.")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--json", "Output the stable JSON snapshot")
  .option("--list", "Also list members by name (human output)")
  .action((opts: { group: string; json?: boolean; list?: boolean }) => {
    let state;
    try {
      state = loadState(opts.group);
    } catch (error) {
      if (error instanceof CorruptStateError) {
        console.error(error.message);
        process.exit(2);
      }
      throw error;
    }
    if (!state) {
      if (opts.json) {
        console.log(JSON.stringify({ schemaVersion: 1, group: opts.group, status: "never_watched" }, null, 2));
      } else {
        console.error(`No watcher state for "${opts.group}" (${statePath(opts.group)}). Run: skool watch -g ${opts.group} --once`);
      }
      process.exit(1);
    }

    const snap = buildSnapshot(state, new Date());
    if (opts.json) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }

    const c = snap.counts;
    console.log(`Group: ${snap.groupName ?? snap.group}`);
    console.log(`Members: ${c.members}${c.departuresAwaitingConfirmation ? ` (${c.departuresAwaitingConfirmation} missing, awaiting confirmation)` : ""}`);
    if (c.byTier) {
      console.log(`Tiers: ${Object.entries(c.byTier).map(([t, n]) => `${t}=${n}`).join(", ")}`);
    } else {
      console.log("Tiers: not available (see `skool watch-doctor --probe`)");
    }
    console.log(`Pending requests: ${c.pending ?? "not watched"}`);
    console.log(`Departures recorded: ${snap.departed.length}`);
    console.log(`Last pass: ${snap.read.lastRunAt ?? "never"}`);
    console.log(`Last complete read: ${snap.read.lastCompleteAt ?? "never"}`);
    console.log(
      snap.read.healthy
        ? "Health: OK"
        : `Health: FAILING x${snap.read.consecutiveFailures}${snap.read.problem ? ` (${snap.read.problem.kind}: ${snap.read.problem.detail})` : ""}`
    );
    console.log(`Alerts waiting to be sent: ${state.outbox.length}`);
    if (opts.list) {
      console.log();
      for (const m of snap.members) {
        console.log(`  ${m.name} (@${m.handle})  ${m.tier ?? "-"}  joined ${m.joinedAt?.slice(0, 10) ?? "?"}  ${m.status}`);
      }
    }
  });
