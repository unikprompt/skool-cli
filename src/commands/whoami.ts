import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";

/**
 * Two answers in one: whether Skool accepts the saved session, and whether
 * the account of that session can see the group. Read-only.
 */
export const whoamiCommand = new Command("whoami")
  .description("Check that your Skool session is active and that its account can see the group")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--json", "Output JSON (code, session, seesGroup, isAdmin)")
  .action(async (opts: { group: string; json?: boolean }) => {
    const client = new SkoolClient();
    try {
      const access = await client.checkGroupAccess(opts.group);
      if (opts.json) {
        const { groupName: _name, ...safe } = access;
        console.log(JSON.stringify({ group: opts.group, ...safe }, null, 2));
      } else {
        console.log(access.ok ? `OK: ${access.message}` : `FAIL: ${access.message}`);
      }
      process.exit(access.ok ? 0 : 1);
    } finally {
      await client.close();
    }
  });
