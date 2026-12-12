/**
 * Reads the community feed and whole conversations (a post with all its
 * comments and replies) through an injected, paced transport. Only GETs.
 *
 * Every failure comes back as a problem with a stable `kind`; a read that
 * could not get everything says so (`complete: false`) instead of passing
 * a part for the whole.
 */

import type { ApiFail, ApiGetter, ApiResult } from "./api-fetch.js";
import { SKOOL_BASE_URL } from "./config.js";
import type { SessionChecker } from "./group-reader.js";
import type { PageFetch, PageFetchFail, PageFetcher } from "./page-fetch.js";
import type { Pacer } from "./pacer.js";
import {
  type Person,
  orderComments,
  parseCommentsResponse,
  parseFeedPage,
  parsePostPage,
  postUrl,
  type Thread,
  type ThreadComment,
  type ThreadPost,
} from "./skool-threads.js";

export type CommunityProblemKind =
  | "no_session"
  | "session_expired"
  | "no_access"
  | "blocked"
  | "rate_limited"
  | "not_found"
  | "network"
  | "http_error"
  /** Skool answered, but not in the shape this program knows */
  | "structure_changed"
  /** This run used up its request allowance; the rest waits for the next run */
  | "budget_exhausted"
  /** Read, but not all of it */
  | "partial";

export interface CommunityProblem {
  kind: CommunityProblemKind;
  detail: string;
}

interface BudgetFail {
  ok: false;
  kind: "budget_exhausted";
  detail: string;
}

/** The only doors to Skool that reading code gets: paced, sequential, GET only. */
export interface CommunityTransport {
  page(url: string): Promise<PageFetch | BudgetFail>;
  api(path: string): Promise<ApiResult | BudgetFail>;
  checkSession?: SessionChecker;
  /** Requests made so far in this run */
  requests(): number;
}

const OUT_OF_BUDGET: BudgetFail = {
  ok: false,
  kind: "budget_exhausted",
  detail: "This run reached its request limit; the rest will be read on the next run",
};

export function pacedTransport(
  deps: { fetchPage: PageFetcher; apiGet: ApiGetter; checkSession?: SessionChecker },
  pacer: Pacer
): CommunityTransport {
  return {
    page: (url) => pacer.run<PageFetch | BudgetFail>(() => deps.fetchPage(url), () => OUT_OF_BUDGET),
    api: (path) => pacer.run<ApiResult | BudgetFail>(() => deps.apiGet(path), () => OUT_OF_BUDGET),
    checkSession: deps.checkSession,
    requests: () => pacer.used,
  };
}

export function pageProblem(fail: PageFetchFail | BudgetFail): CommunityProblem {
  if (fail.kind === "no_next_data") return { kind: "structure_changed", detail: fail.detail };
  if (fail.kind === "http_error" && "status" in fail && fail.status === 404) {
    return { kind: "not_found", detail: "That page does not exist (HTTP 404)" };
  }
  return { kind: fail.kind, detail: fail.detail };
}

export function apiProblem(fail: ApiFail | BudgetFail): CommunityProblem {
  if (fail.kind === "bad_response") return { kind: "structure_changed", detail: fail.detail };
  return { kind: fail.kind, detail: fail.detail };
}

/** A page loaded but is not what was asked for: find out why. */
async function explainWrongPage(
  what: string,
  looksLike: "login" | "about" | "other",
  route: string,
  checkSession?: SessionChecker
): Promise<CommunityProblem> {
  const session = checkSession ? await checkSession() : "unknown";
  if (session === "expired") return { kind: "session_expired", detail: "Skool no longer accepts the saved session" };
  if (looksLike === "login") return { kind: "session_expired", detail: "Skool showed the login page" };
  if (looksLike === "about") {
    return session === "valid"
      ? { kind: "no_access", detail: `Skool showed the group's public page instead of ${what}: this account cannot see it` }
      : { kind: "session_expired", detail: `Skool showed the group's public page instead of ${what}: the session is probably not valid` };
  }
  return {
    kind: "structure_changed",
    detail: `The page has no ${what} (route ${route || "unknown"}); Skool may have changed it, or it does not exist`,
  };
}

// ------------------------------------------------------------------
// Feed
// ------------------------------------------------------------------

export type FeedRead =
  | { ok: true; posts: ThreadPost[]; groupId: string | null; groupName: string | null }
  | { ok: false; problem: CommunityProblem };

/** One page of the community feed, in the order Skool shows it. */
export async function readFeedPage(t: CommunityTransport, group: string, page = 1): Promise<FeedRead> {
  const url = `${SKOOL_BASE_URL}/${group}${page > 1 ? `?p=${page}` : ""}`;
  const res = await t.page(url);
  if (!res.ok) return { ok: false, problem: pageProblem(res) };
  const parsed = parseFeedPage(res.data, group);
  if (parsed.kind === "not_feed") {
    return { ok: false, problem: await explainWrongPage("the list of posts", parsed.looksLike, parsed.route, t.checkSession) };
  }
  return { ok: true, posts: parsed.posts, groupId: parsed.groupId, groupName: parsed.groupName };
}

/** Find a post by id among the first pages of the feed (to learn its URL). */
export async function findPostById(
  t: CommunityTransport,
  group: string,
  id: string,
  maxPages = 3
): Promise<{ ok: true; post: ThreadPost; groupId: string | null } | { ok: false; problem: CommunityProblem }> {
  const seen = new Set<string>();
  for (let page = 1; page <= maxPages; page++) {
    const feed = await readFeedPage(t, group, page);
    if (!feed.ok) return feed;
    const hit = feed.posts.find((p) => p.id === id);
    if (hit) return { ok: true, post: hit, groupId: feed.groupId };
    const fresh = feed.posts.filter((p) => !seen.has(p.id));
    if (fresh.length === 0) break;
    fresh.forEach((p) => seen.add(p.id));
  }
  return {
    ok: false,
    problem: { kind: "not_found", detail: `No post with id ${id} among the latest posts. Use its link or slug instead.` },
  };
}

// ------------------------------------------------------------------
// One conversation
// ------------------------------------------------------------------

export interface ThreadReadOk {
  ok: true;
  thread: Thread;
  /** Every comment Skool says the post has was read */
  complete: boolean;
  declaredComments: number | null;
  groupId: string | null;
  groupName: string | null;
  /** Where the comments came from */
  via: ("page" | "api")[];
  /** Set when the read is not complete */
  problem: CommunityProblem | null;
}

export type ThreadRead = ThreadReadOk | { ok: false; problem: CommunityProblem };

export interface ThreadReadOptions {
  /** Group id, when already known (the post page usually carries it) */
  groupId?: string | null;
  /** Most API batches to ask for after the first two */
  maxExtraBatches?: number;
}

/**
 * A post with all its comments and replies, in reading order.
 *
 * The post page carries the post and a first batch of comments. If Skool
 * says there are more, the comment tree is asked from the API: newest
 * batch, oldest batch, then further batches while new comments keep
 * coming.
 */
export async function readThread(
  t: CommunityTransport,
  group: string,
  slug: string,
  options: ThreadReadOptions = {}
): Promise<ThreadRead> {
  const res = await t.page(postUrl(group, slug));
  if (!res.ok) return { ok: false, problem: pageProblem(res) };
  const parsed = parsePostPage(res.data, group);
  if (parsed.kind === "not_post") {
    return { ok: false, problem: await explainWrongPage("a post", parsed.looksLike, parsed.route, t.checkSession) };
  }

  const post = parsed.post;
  const groupId = parsed.groupId ?? options.groupId ?? null;
  const declared = post.commentCount;
  let comments: ThreadComment[] = parsed.comments;
  const via: ("page" | "api")[] = ["page"];
  const enough = () => declared !== null && comments.length >= declared;

  let reachedEnd = false;
  let apiTrouble: CommunityProblem | null = null;

  if (!enough() && groupId) {
    const base = `/posts/${post.id}/comments?group-id=${groupId}`;
    let cursor: string | null = null;
    const batch = async (query: string): Promise<number | null> => {
      const r = await t.api(`${base}&${query}`);
      if (!r.ok) {
        apiTrouble = apiProblem(r);
        return null;
      }
      const tree = parseCommentsResponse(r.data, post, group);
      if (!tree) {
        apiTrouble = { kind: "structure_changed", detail: "The comments answer has no comment tree" };
        return null;
      }
      if (!via.includes("api")) via.push("api");
      const before = comments.length;
      comments = orderComments([...comments, ...tree.comments]);
      cursor = tree.last;
      return comments.length - before;
    };

    // Newest batch, then oldest batch
    const head = await batch("limit=25&pinned=true");
    if (head !== null && !enough()) {
      const tail = await batch("tail=true");
      if (tail !== null && !enough()) {
        // Middle of a long thread: follow Skool's cursor while it brings new comments
        let extra = 0;
        const max = options.maxExtraBatches ?? 6;
        while (!enough() && cursor && extra < max) {
          const added: number | null = await batch(`limit=25&created-gt=${encodeURIComponent(cursor)}`);
          extra += 1;
          if (added === null) break;
          if (added === 0) {
            reachedEnd = true;
            break;
          }
        }
        if (!cursor && tail === 0 && head === 0) reachedEnd = true;
      }
    }
  }

  // The API may send comments with only the author's id: take the name from
  // wherever the same person appears with one (the page, another comment)
  const names = new Map<string, Person>();
  for (const p of [post.author, ...comments.map((c) => c.author)]) {
    if (p.id && p.name && !names.has(p.id)) names.set(p.id, p);
  }
  comments = comments.map((c) => (!c.author.name && names.has(c.author.id) ? { ...c, author: names.get(c.author.id) as Person } : c));

  const complete = declared !== null ? comments.length >= declared : reachedEnd;
  let problem: CommunityProblem | null = null;
  if (!complete) {
    const why = apiTrouble
      ? ` (${(apiTrouble as CommunityProblem).kind}: ${(apiTrouble as CommunityProblem).detail})`
      : !groupId
        ? " (the group id is not on the page, so the full comment tree could not be asked for)"
        : "";
    problem = {
      kind: "partial",
      detail:
        declared !== null
          ? `Read ${comments.length} of ${declared} comments${why}`
          : `Read ${comments.length} comments; Skool does not say how many there are, so this may not be all${why}`,
    };
  }

  return {
    ok: true,
    thread: { post, comments },
    complete,
    declaredComments: declared,
    groupId,
    groupName: parsed.groupName,
    via,
    problem,
  };
}
