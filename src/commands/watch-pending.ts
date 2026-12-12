import { Command } from "commander";
import { addWatchOptions, runWatchCommand, type WatchCliOptions } from "./watch.js";

/**
 * Kept for compatibility. Same engine as `skool watch`, announcing only
 * pending requests (members are still tracked so the state stays whole).
 */
export const watchPendingCommand = addWatchOptions(
  new Command("watch-pending").description(
    "Watch for pending membership requests only (requires admin auth). See `watch` for everything."
  )
).action(async (opts: WatchCliOptions) => {
  await runWatchCommand(opts, { watchPending: true, notifyMembers: false });
});
