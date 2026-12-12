import { Command } from "commander";
import { addWatchOptions, runWatchCommand, type WatchCliOptions } from "./watch.js";

/**
 * Kept for compatibility. Same engine as `skool watch`, without pending
 * requests unless --include-pending is given.
 */
export const watchMembersCommand = addWatchOptions(
  new Command("watch-members")
    .description("Watch for members joining and leaving (alias of `watch --no-pending`)")
    .option("--include-pending", "Also watch pending membership requests")
    .option("--welcome <message>", "(Removed: the watcher is read-only and never sent this message)")
).action(async (opts: WatchCliOptions & { includePending?: boolean; welcome?: string }) => {
  if (opts.welcome) {
    console.error("Note: --welcome is ignored. The watcher only reads and alerts; it never messages members.");
  }
  await runWatchCommand(opts, { watchPending: Boolean(opts.includePending), notifyMembers: true });
});
