import { Command } from "commander";
import { SkoolClient } from "../core/skool-client.js";
import { SKOOL_BASE_URL } from "../core/config.js";
import { describeAnswer, parseChannelList, parseChatMessages, parseNotifications, slugFromLink } from "../core/inbox-runner.js";
import { probeUsers, type ProbeField } from "../core/skool-pages.js";
import { commentFieldNames, parseFeedPage, parsePostRef, rec } from "../core/skool-threads.js";
import { apiProblem, pageProblem, readThread, type CommunityProblem, type CommunityTransport } from "../core/thread-reader.js";
import { explainWrongPage } from "../core/wrong-page.js";
import { EXIT, openTransport, requireGroup, writeOut } from "./community-shared.js";

/**
 * ok: read and as expected. fail: could not be read, or not in the shape
 * this program knows. no_data: there is nothing in the group to check it
 * with (no comments, no private conversations); not a failure.
 */
type CheckStatus = "ok" | "fail" | "no_data";

interface Check {
  name: string;
  status: CheckStatus;
  /** false only when status is "fail" */
  ok: boolean;
  /** Counts, yes/no answers and field names only */
  facts: Record<string, string | number | boolean | null>;
  problem: CommunityProblem | null;
  /** Why there was nothing to check, or what a passing check could not prove */
  note?: string;
  /** Field paths and value shapes, never values */
  shape?: ProbeField[];
}

function check(name: string, status: CheckStatus, facts: Check["facts"], extra: Partial<Check> = {}): Check {
  return { name, status, ok: status !== "fail", facts, problem: null, ...extra };
}

function failed(name: string, problem: CommunityProblem, facts: Check["facts"] = {}): Check {
  return check(name, "fail", facts, { problem });
}

function shapes(records: unknown[]): ProbeField[] {
  return probeUsers(records.filter((r) => r && typeof r === "object") as Record<string, unknown>[]);
}

const LABEL: Record<CheckStatus, string> = { ok: "OK  ", fail: "FAIL", no_data: "N/A " };

/**
 * Checks, against the real group, everything the inbox assumes about
 * Skool. Prints COUNTS and FIELD NAMES only: no names, no texts, no ids of
 * people. Its output is safe to paste into a chat.
 *
 * An empty community is not a broken one: a check that has nothing to look
 * at (no comments yet, no private conversations) is reported as N/A, "no
 * data to check", and does not make the command fail.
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
    const { transport: paced, pacer } = openTransport(client, { budget: 14 });
    // Keep the last page read, to describe its shape without asking for it twice
    let lastPage: Record<string, unknown> | null = null;
    const transport: CommunityTransport = {
      ...paced,
      page: async (url) => {
        const res = await paced.page(url);
        lastPage = res.ok ? res.data : null;
        return res;
      },
    };
    const checks: Check[] = [];

    try {
      // 1. Session
      const selfId = client.getSelfId();
      checks.push(
        check("session", selfId !== null ? "ok" : "fail", {
          savedSession: client.getSessionInfo().hasAuthCookie,
          accountIdReadable: selfId !== null,
        }, { problem: selfId ? null : { kind: "no_session", detail: "No usable saved session. Run: skool login" } })
      );

      // 2. Feed
      let groupId: string | null = null;
      let pick: string | null = opts.post ? (parsePostRef(opts.post).slug ?? null) : null;
      /** Set when the posts say nothing about comments: decided after reading one conversation */
      let silentFeed: { index: number } | null = null;
      let wrongPage = false;
      const page = await transport.page(`${SKOOL_BASE_URL}/${group}`);
      if (!page.ok) {
        checks.push(failed("feed", pageProblem(page)));
      } else {
        const feed = parseFeedPage(page.data, group);
        if (feed.kind === "not_feed") {
          // The same diagnosis the inbox and the watcher give
          wrongPage = true;
          checks.push(
            failed("feed", await explainWrongPage("the list of posts", feed.looksLike, feed.route, transport.checkSession), {
              route: feed.route,
              looksLike: feed.looksLike,
            })
          );
        } else {
          groupId = feed.groupId;
          const posts = feed.posts;
          const trees = rec(rec(rec(page.data).props).pageProps).postTrees as unknown[];
          const loose = posts.filter((p) => !p.pinned);
          const activity = loose.map((p) => p.lastCommentAt ?? p.createdAt ?? "");
          const ordered = activity.every((v, i) => i === 0 || v <= activity[i - 1]);
          const withCount = posts.filter((p) => p.commentCount !== null).length;
          const withLast = posts.filter((p) => p.lastCommentAt !== null).length;
          const names = trees.map((t) => commentFieldNames(t));
          const facts: Check["facts"] = {
            posts: posts.length,
            pinned: posts.length - loose.length,
            groupIdOnPage: groupId !== null,
            withSlug: posts.filter((p) => p.slug).length,
            withAuthorId: posts.filter((p) => p.author.id).length,
            withCreatedAt: posts.filter((p) => p.createdAt).length,
            withUpdatedAt: posts.filter((p) => p.updatedAt).length,
            withCommentCount: withCount,
            withLastCommentTime: withLast,
            commentCountField: names.find((n) => n.count)?.count ?? null,
            lastCommentField: names.find((n) => n.last)?.last ?? null,
            orderedByLatestActivity: loose.length > 1 ? ordered : null,
            ownPosts: selfId ? posts.filter((p) => p.author.id === selfId).length : null,
          };
          const shape = opts.shape ? { shape: shapes(trees) } : {};
          if (!pick) {
            // The post most likely to have comments: by count, then by latest change
            pick =
              [...posts].sort(
                (a, b) => (b.commentCount ?? 0) - (a.commentCount ?? 0) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")
              )[0]?.slug ?? null;
          }
          if (posts.length === 0) {
            checks.push(check("feed", "no_data", facts, { note: "No data to check: the group has no posts yet.", ...shape }));
          } else if (withCount === 0 && withLast === 0) {
            silentFeed = { index: checks.length };
            checks.push(check("feed", "no_data", facts, shape));
          } else {
            checks.push(check("feed", "ok", facts, shape));
          }
        }
      }

      // 3. One conversation
      let commentsInPicked: number | null = null;
      if (pick) {
        lastPage = null;
        const read = await readThread(transport, group, pick, { groupId });
        if (!read.ok) {
          checks.push(failed("conversation", read.problem));
        } else {
          const cs = read.thread.comments;
          const tree = rec(rec(rec(lastPage).props).pageProps).postTree;
          const names = commentFieldNames(tree);
          commentsInPicked = Math.max(cs.length, read.declaredComments ?? 0);
          checks.push(
            check("conversation", read.complete ? "ok" : "fail", {
              declaredComments: read.declaredComments,
              readComments: cs.length,
              complete: read.complete,
              via: read.via.join("+"),
              commentCountField: names.count,
              lastCommentField: names.last,
              firstLevel: cs.filter((c) => c.depth === 1).length,
              replies: cs.filter((c) => c.depth === 2).length,
              withAuthorId: cs.filter((c) => c.author.id).length,
              withAuthorName: cs.filter((c) => c.author.name).length,
              withCreatedAt: cs.filter((c) => c.createdAt).length,
              withMentions: cs.filter((c) => c.mentions.length > 0).length,
              groupIdKnown: read.groupId !== null,
            }, {
              problem: read.problem,
              ...(read.complete && cs.length === 0
                ? { note: "The post was read, but it has no comments: reading comments and replies is not checked yet." }
                : {}),
              ...(opts.shape && tree ? { shape: shapes([tree]) } : {}),
            })
          );
        }
      } else if (!wrongPage && checks.some((c) => c.name === "feed" && c.status !== "fail")) {
        checks.push(check("conversation", "no_data", {}, { note: "No data to check: there is no post to read." }));
      }

      // 2b. A feed whose posts say nothing about comments: zero comments, or a changed page?
      if (silentFeed) {
        const feedCheck = checks[silentFeed.index];
        if (commentsInPicked !== null && commentsInPicked > 0) {
          feedCheck.status = "fail";
          feedCheck.ok = false;
          feedCheck.problem = {
            kind: "structure_changed",
            detail: `The feed carries neither a comment count nor a last-comment time, even for a post that has ${commentsInPicked} comment(s)`,
          };
        } else {
          feedCheck.note =
            "No data to check: no post here has comments, and for those Skool sends neither the comment count nor the last-comment time. " +
            "That counts as zero comments. Which fields carry them is checked once a comment exists.";
        }
      }

      // 4. Notifications
      if (!wrongPage) {
        const notes = await transport.api("/self/notifications?type=all&limit=30");
        if (!notes.ok) {
          checks.push(failed("notifications", apiProblem(notes)));
        } else {
          const list = parseNotifications(notes.data);
          const actions: Record<string, number> = {};
          for (const n of list ?? []) actions[n.action || "(none)"] = (actions[n.action || "(none)"] ?? 0) + 1;
          checks.push(
            check("notifications", list ? "ok" : "fail", {
              count: list?.length ?? 0,
              withDate: list?.filter((n) => n.createdAt).length ?? 0,
              withLinkToThisGroup: list?.filter((n) => slugFromLink(n.link, group)).length ?? 0,
              ...Object.fromEntries(Object.entries(actions).map(([k, v]) => [`action:${k}`, v])),
            }, {
              problem: list ? null : { kind: "structure_changed", detail: `The notifications answer has no list. The answer was ${describeAnswer(notes.data)}` },
              ...(opts.shape && Array.isArray(notes.data.messages) ? { shape: shapes(notes.data.messages) } : {}),
            })
          );
        }
      }

      // 5. Private conversations (the list only, unless --messages)
      const chats = wrongPage ? null : await transport.api("/self/chat-channels?offset=0&limit=30&last=true&unread-only=false");
      if (chats && !chats.ok) {
        checks.push(failed("messages", apiProblem(chats)));
      } else if (chats) {
        const listed = parseChannelList(chats.data);
        const channels = listed.kind === "list" ? listed.channels : [];
        const facts: Check["facts"] = {
          conversations: channels.length,
          withLastMessageTime: channels.filter((c) => rec(c).last_message_at ?? rec(c).lastMessageAt).length,
          withUnread: channels.filter((c) => Number(rec(rec(c).metadata).num_unread ?? 0) > 0).length,
          answerShape: describeAnswer(chats.data),
        };
        if (listed.kind === "unknown") {
          checks.push(failed("messages", { kind: "structure_changed", detail: listed.detail }, facts));
        } else if (channels.length === 0) {
          checks.push(
            check("messages", "no_data", facts, {
              note:
                "No data to check: this account has no private conversations" +
                (listed.kind === "none" ? " (Skool sent no list at all, which is how it says so)" : "") +
                ". Reading private messages is checked once one exists.",
            })
          );
        } else {
          let problem: CommunityProblem | null = null;
          if (opts.messages) {
            const id = String(rec(channels[0]).id ?? "");
            const m = await transport.api(`/channels/${id}/messages?after=00000000000000000000000000000001&limit=30`);
            if (!m.ok) problem = apiProblem(m);
            else {
              const list = parseChatMessages(m.data);
              facts.messagesInLatest = list?.length ?? 0;
              facts.messagesWithDate = list?.filter((x) => x.createdAt).length ?? 0;
              facts.messagesWithSender = list?.filter((x) => x.fromId).length ?? 0;
              facts.messagesFromMe = selfId ? (list?.filter((x) => x.fromId === selfId).length ?? 0) : null;
              if (!list) problem = { kind: "structure_changed", detail: `The messages answer has no list. The answer was ${describeAnswer(m.data)}` };
            }
          }
          checks.push(
            check("messages", problem ? "fail" : "ok", facts, {
              problem,
              ...(opts.shape ? { shape: shapes(channels) } : {}),
            })
          );
        }
      }
    } finally {
      await client.close();
    }

    const allOk = checks.every((c) => c.status !== "fail");
    const noData = checks.filter((c) => c.status === "no_data").map((c) => c.name);
    if (opts.json) {
      await writeOut(JSON.stringify({ schemaVersion: 2, group, ok: allOk, notChecked: noData, requests: pacer.used, checks }, null, 2));
    } else {
      console.log(`Inbox check for ${group} (counts and field names only; safe to share)\n`);
      for (const c of checks) {
        console.log(`${LABEL[c.status]} ${c.name}`);
        for (const [k, v] of Object.entries(c.facts)) console.log(`       ${k}: ${v}`);
        if (c.problem) console.log(`       problem: ${c.problem.kind} (${c.problem.detail})`);
        if (c.note) console.log(`       note: ${c.note}`);
        if (c.shape) for (const f of c.shape) console.log(`       . ${f.path}  [${f.shapes.join("|")}]  in ${f.present}`);
      }
      const verdict = !allOk
        ? "Something could not be read: see FAIL above."
        : noData.length > 0
          ? `Everything that could be checked can be read. No data yet to check: ${noData.join(", ")} (N/A above; not a failure).`
          : "Everything the inbox needs can be read.";
      console.log(`\nRequests made: ${pacer.used}. ${verdict}`);
    }
    process.exit(allOk ? EXIT.ok : EXIT.readFailed);
  });
