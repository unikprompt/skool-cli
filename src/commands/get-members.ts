import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import { readMembers } from "../core/group-reader.js";
import { loadTierConfig } from "../core/watch-runner.js";

export const getMembersCommand = new Command("get-members")
  .description("List or search members in a Skool group")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("-s, --search <query>", "Search by name")
  .option("--all", "Read every page of the member list (without it, only the first page is returned)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const client = new SkoolClient();
    try {
      if (opts.all) {
        // Full, verified read: fails loudly rather than return a partial list
        const read = await readMembers((url) => client.fetchPageData(url), opts.group, {
          tier: loadTierConfig(opts.group),
          checkSession: () => client.checkSessionStatus(),
        });
        if (!read.ok || !read.complete) {
          console.error(
            `Could not read the full member list: ${read.problem?.kind ?? "unknown"} (${read.problem?.detail ?? ""})`
          );
          process.exitCode = 2;
          return;
        }
        if (opts.json) {
          console.log(JSON.stringify(read.items, null, 2));
        } else {
          console.log(`${read.items.length} member(s):\n`);
          for (const m of read.items) {
            console.log(`  ${m.name} (@${m.handle})  ${m.role}${m.tier ? `  ${m.tier}` : ""}  joined ${m.joinedAt?.slice(0, 10) ?? "?"}`);
          }
        }
        return;
      }

      const result = await client.getMembers(opts.group, opts.search);

      if (!result.success) {
        console.error("Failed to get members.");
        process.exitCode = 1;
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(result.members, null, 2));
      } else {
        if (result.members.length === 0) {
          console.log(opts.search ? `No members found matching "${opts.search}".` : "No members found.");
        } else {
          console.log(`${result.members.length} member(s)${opts.search ? ` matching "${opts.search}"` : ""}:\n`);
          for (const m of result.members) {
            console.log(`  ${m.firstName} ${m.lastName} (@${m.name})`);
            console.log(`  Level ${m.level} | ${m.points} pts | ${m.role}`);
            if (m.bio) console.log(`  ${m.bio.slice(0, 60)}`);
            console.log();
          }
        }
      }
    } finally {
      await client.close();
    }
  });
