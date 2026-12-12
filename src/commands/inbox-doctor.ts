import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import { SKOOL_BASE_URL } from "../core/config.js";
import { parseChatMessages, parseNotifications, slugFromLink } from "../core/inbox-runner.js";
import { probeUsers, type ProbeField } from "../core/skool-pages.js";
import { parseFeedPage, parsePostRef, rec } from "../core/skool-threads.js";
import { apiProblem, pageProblem, readThread, type CommunityProblem } from "../core/thread-reader.js";
import { EXIT, openTransport, requireGroup, writeOut } from "./community-shared.js";

interface Check {
  name: string;
  ok: boolean;
  /** Counts and yes/no answers only */
  facts: Record<string, string | number | boolean | null>;
  problem: CommunityProblem | null;
  /** Field paths and value shapes, never values */
  shape?: ProbeField[];
}

function shapes(records: unknown[]): ProbeField[] {
  return probeUsers(records.filter((r) => r && typeof r === "object") as Record<string, unknown>[]);
}

/**
 * Checks, against the real group, everything the inbox assumes about
 * Skool. Prints COUNTS and FIELD NAMES only: no names, no texts, no ids of
 * people. Its output is safe to paste into a chat.
 */
export const inboxDoctorCommand = new Command("inbox-doctor")
  .description("Check that the inbox can read this group. Prints counts and field names only, never names or texts (read-only)")
  .requiredOption("-g, --group <slug>", "Skool group slug", process.env.SKOOL_GROUP)
  .option("--post <ref>", "Also read this conversation (link or slug). Default: the post with most comments on the first page")
  .option("--messages", "Also read the latest private conversation (reading it may mark it as read in Skool)")
  .option("--shape", "Also print field names and value shapes of what Skool sends")
  .option("--json", "Output JSON")
  .action(async (opts: { group: string; post?: string; messages?: boolean; shape?: boolean; json?: boolean }) => {
    const group = requireGroup(opts.group);
    const client = new SkoolClient();
    const { transport, pacer } = openTransport(client, { budget: 14 });
    const checks: Check[] = [];

    try {
      // 1. Session
      const selfId = client.getSelfId();
      checks.push({
        name: "session",
        ok: selfId !== null,
        facts: { savedSession: client.getSessionInfo().hasAuthCookie, accountIdReadable: selfId !== null },
        problem: selfId ? null : { kind: "no_session", detail: "No usable saved session. Run: skool login" },
      });

      // 2. Feed
      let groupId: string | null = null;
      let pick: string | null = opts.post ? (parsePostRef(opts.post).slug ?? null) : null;
      const page = await transport.page(`${SKOOL_BASE_URL}/${group}`);
      if (!page.ok) {
        checks.push({ name: "feed", ok: false, facts: {}, problem: pageProblem(page) });
      } else {
        const feed = parseFeedPage(page.data, group);
        if (feed.kind === "not_feed") {
          checks.push({
            name: "feed",
            ok: false,
            facts: { route: feed.route, looksLike: feed.looksLike },
            problem: { kind: feed.looksLike === "other" ? "structure_changed" : "session_expired", detail: "The page has no list of posts" },
          });
        } else {
          groupId = feed.groupId;
          const posts = feed.posts;
          const loose = posts.filter((p) => !p.pinned);
          const activity = loose.map((p) => p.lastCommentAt ?? p.createdAt ?? "");
          const ordered = activity.every((v, i) => i === 0 || v <= activity[i - 1]);
          const withCount = posts.filter((p) => p.commentCount !== null).length;
          const withLast = posts.filter((p) => p.lastCommentAt !== null).length;
          checks.push({
            name: "feed",
            ok: posts.length > 0 && (withCount > 0 || withLast > 0),
            facts: {
              posts: posts.length,
              pinned: posts.length - loose.length,
              groupIdOnPage: groupId !== null,
              withSlug: posts.filter((p) => p.slug).length,
              withAuthorId: posts.filter((p) => p.author.id).length,
              withCreatedAt: posts.filter((p) => p.createdAt).length,
              withCommentCount: withCount,
              withLastCommentTime: withLast,
              orderedByLatestActivity: loose.length > 1 ? ordered : null,
              ownPosts: selfId ? posts.filter((p) => p.author.id === selfId).length : null,
            },
            problem:
              posts.length === 0
                ? { kind: "structure_changed", detail: "The list of posts is empty" }
                : withCount === 0 && withLast === 0
                  ? { kind: "structure_changed", detail: "Posts carry neither a comment count nor a last-comment time" }
                  : null,
            ...(opts.shape ? { shape: shapes(rec(rec(rec(page.data).props).pageProps).postTrees as unknown[]) } : {}),
          });
          if (!pick) {
            pick = [...posts].sort((a, b) => (b.commentCount ?? 0) - (a.commentCount ?? 0))[0]?.slug ?? null;
          }
        }
      }

      // 3. One conversation
      if (pick) {
        const read = await readThread(transport, group, pick, { groupId });
        if (!read.ok) {
          checks.push({ name: "conversation", ok: false, facts: {}, problem: read.problem });
        } else {
          const cs = read.thread.comments;
          checks.push({
            name: "conversation",
            ok: read.complete,
            facts: {
              declaredComments: read.declaredComments,
              readComments: cs.length,
              complete: read.complete,
              via: read.via.join("+"),
              firstLevel: cs.filter((c) => c.depth === 1).length,
              replies: cs.filter((c) => c.depth === 2).length,
              withAuthorId: cs.filter((c) => c.author.id).length,
              withAuthorName: cs.filter((c) => c.author.name).length,
              withCreatedAt: cs.filter((c) => c.createdAt).length,
              withMentions: cs.filter((c) => c.mentions.length > 0).length,
              groupIdKnown: read.groupId !== null,
            },
            problem: read.problem,
          });
        }
      } else {
        checks.push({ name: "conversation", ok: false, facts: {}, problem: { kind: "not_found", detail: "No post to try" } });
      }

      // 4. Notifications
      const notes = await transport.api("/self/notifications?type=all&limit=30");
      if (!notes.ok) {
        checks.push({ name: "notifications", ok: false, facts: {}, problem: apiProblem(notes) });
      } else {
        const list = parseNotifications(notes.data);
        const actions: Record<string, number> = {};
        for (const n of list ?? []) actions[n.action || "(none)"] = (actions[n.action || "(none)"] ?? 0) + 1;
        checks.push({
          name: "notifications",
          ok: list !== null,
          facts: {
            count: list?.length ?? 0,
            withDate: list?.filter((n) => n.createdAt).length ?? 0,
            withLinkToThisGroup: list?.filter((n) => slugFromLink(n.link, group)).length ?? 0,
            ...Object.fromEntries(Object.entries(actions).map(([k, v]) => [`action:${k}`, v])),
          },
          problem: list ? null : { kind: "structure_changed", detail: "The notifications answer has no list" },
          ...(opts.shape && Array.isArray(notes.data.messages) ? { shape: shapes(notes.data.messages) } : {}),
        });
      }

      // 5. Private conversations (the list only, unless --messages)
      const chats = await transport.api("/self/chat-channels?offset=0&limit=30&last=true&unread-only=false");
      if (!chats.ok) {
        checks.push({ name: "messages", ok: false, facts: {}, problem: apiProblem(chats) });
      } else {
        const channels = Array.isArray(chats.data.channels) ? (chats.data.channels as unknown[]) : null;
        const facts: Check["facts"] = {
          conversations: channels?.length ?? 0,
          withLastMessageTime: channels?.filter((c) => rec(c).last_message_at ?? rec(c).lastMessageAt).length ?? 0,
          withUnread: channels?.filter((c) => Number(rec(rec(c).metadata).num_unread ?? 0) > 0).length ?? 0,
        };
        let problem: CommunityProblem | null = channels ? null : { kind: "structure_changed", detail: "The conversations answer has no list" };
        if (opts.messages && channels && channels.length > 0) {
          const id = String(rec(channels[0]).id ?? "");
          const m = await transport.api(`/channels/${id}/messages?after=00000000000000000000000000000001&limit=30`);
          if (!m.ok) problem = apiProblem(m);
          else {
            const list = parseChatMessages(m.data);
            facts.messagesInLatest = list?.length ?? 0;
            facts.messagesWithDate = list?.filter((x) => x.createdAt).length ?? 0;
            facts.messagesWithSender = list?.filter((x) => x.fromId).length ?? 0;
            facts.messagesFromMe = selfId ? (list?.filter((x) => x.fromId === selfId).length ?? 0) : null;
            if (!list) problem = { kind: "structure_changed", detail: "The messages answer has no list" };
          }
        }
        checks.push({
          name: "messages",
          ok: problem === null,
          facts,
          problem,
          ...(opts.shape && channels ? { shape: shapes(channels) } : {}),
        });
      }
    } finally {
      await client.close();
    }

    const allOk = checks.every((c) => c.ok);
    if (opts.json) {
      await writeOut(JSON.stringify({ schemaVersion: 1, group, ok: allOk, requests: pacer.used, checks }, null, 2));
    } else {
      console.log(`Inbox check for ${group} (counts and field names only; safe to share)\n`);
      for (const c of checks) {
        console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name}`);
        for (const [k, v] of Object.entries(c.facts)) console.log(`       ${k}: ${v}`);
        if (c.problem) console.log(`       problem: ${c.problem.kind} (${c.problem.detail})`);
        if (c.shape) for (const f of c.shape) console.log(`       . ${f.path}  [${f.shapes.join("|")}]  in ${f.present}`);
      }
      console.log(`\nRequests made: ${pacer.used}. ${allOk ? "Everything the inbox needs can be read." : "Something could not be read: see FAIL above."}`);
    }
    process.exit(allOk ? EXIT.ok : EXIT.readFailed);
  });
