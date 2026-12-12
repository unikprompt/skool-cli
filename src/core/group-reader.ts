/**
 * Reads the full member list and the pending requests of a Skool group,
 * walking every page, and says whether the read can be trusted as
 * COMPLETE. Departures are only ever derived from complete reads.
 *
 * Read-only: these functions only GET pages.
 */

import type { PageFetcher, PageFetchFail } from "./page-fetch.js";
import {
  parseMembersPage,
  toWatchedMember,
  toWatchedPending,
  type TierConfig,
  type WatchedMember,
  type WatchedPending,
} from "./skool-pages.js";
import { explainWrongPage, type SessionChecker } from "./wrong-page.js";

export type { SessionChecker };

export type ReadProblemKind =
  /** Never logged in on this machine */
  | "no_session"
  /** Skool no longer accepts the saved session */
  | "session_expired"
  /** Logged in, but this account cannot see the list (not a member/admin, or wrong group) */
  | "no_access"
  /** Firewall or rate limit */
  | "blocked"
  | "network"
  | "http_error"
  /** The page loaded but does not look like the members page any more */
  | "structure_changed"
  /** Could not prove the end of the list was reached */
  | "pagination"
  /** Fewer members read than Skool says there are */
  | "count_mismatch"
  /** The read is technically fine but implausible (e.g. empty member list) */
  | "suspicious"
  /** No URL variant returns the pending requests */
  | "pending_unavailable";

export interface ReadProblem {
  kind: ReadProblemKind;
  detail: string;
}

export interface ListRead<T> {
  /** The items returned really are in the list (a partial read can still be ok) */
  ok: boolean;
  /** The WHOLE list was read: absence from `items` means absence from Skool */
  complete: boolean;
  items: T[];
  pagesRead: number;
  declaredTotal: number | null;
  /**
   * Admins Skool says the group has, when the page carries it. Seen on the
   * real site: the page total leaves the admins out, so a complete read can
   * hold up to this many people more than `declaredTotal`.
   */
  declaredAdmins?: number | null;
  problem: ReadProblem | null;
  groupName: string | null;
  /** Why the page walk stopped (diagnostics) */
  ended?: string;
}

export interface PendingRead extends ListRead<WatchedPending> {
  /** Which URL variant returned the pending list */
  variant: string | null;
}

export interface ReadOptions {
  tier?: TierConfig | null;
  /** Asked when a page does not look like the members page, to tell "session expired" from "page changed" */
  checkSession?: SessionChecker;
  /** Safety cap on pages walked */
  maxPages?: number;
  /** Pause between page requests (ms) */
  pageDelayMs?: number;
  baseUrl?: string;
}

const DEFAULT_MAX_PAGES = 500;
const DEFAULT_PAGE_DELAY = 400;

/**
 * Total fields specific enough to prove a read complete when the end of
 * the list is ambiguous. Any declared total can VETO a read (fewer read
 * than declared); only these can vouch for one.
 */
const VOUCHING_TOTAL_FIELDS = new Set(["totalUsers", "totalMembers", "usersTotal", "numMembers"]);

/** URL variants tried for the pending requests tab, in order. */
export const PENDING_VARIANTS: { id: string; query: string }[] = [
  { id: "tab", query: "tab=pending" },
  { id: "t", query: "t=pending" },
];

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function membersUrl(baseUrl: string, group: string, query: string, page: number): string {
  const parts = [query, page > 1 ? `p=${page}` : ""].filter(Boolean);
  return `${baseUrl}/${encodeURIComponent(group)}/-/members${parts.length ? `?${parts.join("&")}` : ""}`;
}

function failToProblem(fail: PageFetchFail): ReadProblem {
  const kind: ReadProblemKind =
    fail.kind === "no_next_data" ? "structure_changed" : (fail.kind as ReadProblemKind);
  return { kind, detail: fail.detail };
}

export interface WalkResult {
  users: Record<string, unknown>[];
  ids: Set<string>;
  pagesRead: number;
  declaredTotal: number | null;
  /** Name of the page field the total came from */
  declaredTotalField: string | null;
  /** Admins the page says the group has (they may not be part of the total) */
  declaredAdmins: number | null;
  groupName: string | null;
  /** Why the walk stopped */
  ended: "empty_page" | "repeat" | "not_found" | "max_pages" | "ignored" | "error";
  problem: ReadProblem | null;
}

/** Walk one members tab page by page until it runs out. */
async function walkTab(
  fetchPage: PageFetcher,
  group: string,
  query: string,
  opts: ReadOptions,
  /**
   * When given: if everyone on the first page is in this set, the tab
   * parameter was ignored (Skool served the normal list). Stop right there.
   */
  stopIfAllIn?: ReadonlySet<string>
): Promise<WalkResult> {
  const baseUrl = opts.baseUrl ?? "https://www.skool.com";
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const delay = opts.pageDelayMs ?? DEFAULT_PAGE_DELAY;

  const result: WalkResult = {
    users: [],
    ids: new Set(),
    pagesRead: 0,
    declaredTotal: null,
    declaredTotalField: null,
    declaredAdmins: null,
    groupName: null,
    ended: "error",
    problem: null,
  };

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(delay);
    const fetched = await fetchPage(membersUrl(baseUrl, group, query, page));

    if (!fetched.ok) {
      // Past the last page some sites answer 404: that is an end marker, not an error
      if (page > 1 && fetched.kind === "http_error" && fetched.status === 404) {
        result.ended = "not_found";
        return result;
      }
      result.problem = failToProblem(fetched);
      return result;
    }

    const parsed = parseMembersPage(fetched.data);
    if (parsed.kind === "not_members") {
      result.problem = await explainWrongPage("the member list", parsed.looksLike, parsed.route, opts.checkSession);
      return result;
    }

    result.pagesRead = page;
    if (page === 1) {
      result.declaredTotal = parsed.declaredTotal;
      result.declaredTotalField = parsed.declaredTotalField;
      result.declaredAdmins = parsed.declaredAdmins;
      result.groupName = parsed.groupName;
    }

    if (parsed.users.length === 0) {
      // Without a trustworthy total, this empty page is the ONLY proof the
      // list ended. A hiccup that returns one empty page mid-list would cut
      // the read short, so ask again before believing it.
      if (page > 1 && result.declaredTotal === null) {
        await sleep(delay);
        const again = await fetchPage(membersUrl(baseUrl, group, query, page));
        const reparsed = again.ok ? parseMembersPage(again.data) : null;
        if (!reparsed || reparsed.kind !== "members" || reparsed.users.length > 0) {
          result.problem = {
            kind: "pagination",
            detail: `Page ${page} came back empty once and differently on a second try`,
          };
          return result;
        }
      }
      result.ended = "empty_page";
      return result;
    }

    if (page === 1 && stopIfAllIn) {
      // People already in the group cannot be pending. If half or more of
      // this page are members, the tab parameter was ignored. Not "all": one
      // person who joined a moment ago must not make the whole member list
      // pass for pending requests. When in doubt this errs towards "pending
      // unavailable" for one pass (which heals by itself) rather than towards
      // announcing members as requests.
      const pageIds = parsed.users.map((u) => (typeof u.id === "string" ? u.id : ""));
      const known = pageIds.filter((id) => id !== "" && stopIfAllIn.has(id)).length;
      if (known * 2 >= pageIds.length) {
        result.ended = "ignored";
        return result;
      }
    }

    let added = 0;
    for (const u of parsed.users) {
      const id = typeof u.id === "string" ? u.id : "";
      if (!id || result.ids.has(id)) continue;
      result.ids.add(id);
      result.users.push(u);
      added++;
    }
    if (added === 0) {
      // Same people again: the page parameter was ignored or clamped
      result.ended = "repeat";
      return result;
    }
  }

  result.ended = "max_pages";
  return result;
}

/**
 * Decide whether a finished walk covered the whole list.
 *
 * About the total Skool declares: on the real site it does NOT count the
 * admins (a group with only its owner says 0 while the list has 1 person).
 * So the total is a lower bound, never an exact count:
 *   - fewer people read than the total: the read is short (veto);
 *   - more people read than the total: normal, those are the admins.
 * The proof that the list ended is the empty page after the last one.
 */
export function judgeCompleteness(
  walk: Pick<WalkResult, "problem" | "ids" | "declaredTotal" | "declaredTotalField" | "declaredAdmins" | "ended">
): { complete: boolean; problem: ReadProblem | null } {
  if (walk.problem) return { complete: false, problem: walk.problem };
  const count = walk.ids.size;

  if (walk.declaredTotal !== null && count < walk.declaredTotal) {
    return {
      complete: false,
      problem: {
        kind: "count_mismatch",
        detail: `Read ${count} but Skool reports ${walk.declaredTotal}`,
      },
    };
  }
  if (walk.ended === "empty_page") return { complete: true, problem: null };
  if (
    (walk.ended === "repeat" || walk.ended === "not_found") &&
    walk.declaredTotal !== null &&
    VOUCHING_TOTAL_FIELDS.has(walk.declaredTotalField ?? "") &&
    (count === walk.declaredTotal ||
      (walk.declaredAdmins !== null && count === walk.declaredTotal + walk.declaredAdmins))
  ) {
    // The end marker was ambiguous, but a member-specific total equal to
    // the exact count read (with or without the admins, which Skool leaves
    // out of it) vouches for it. A generic "total" does not: it could be a
    // page size.
    return { complete: true, problem: null };
  }
  if (walk.ended === "max_pages") {
    return { complete: false, problem: { kind: "pagination", detail: "Too many pages; stopped early" } };
  }
  return {
    complete: false,
    problem: {
      kind: "pagination",
      detail: `Could not confirm the end of the list (${count} read, stop reason: ${walk.ended})`,
    },
  };
}

/** Read every active member of a group. */
export async function readMembers(
  fetchPage: PageFetcher,
  group: string,
  opts: ReadOptions = {}
): Promise<ListRead<WatchedMember> & { rawUsers: Record<string, unknown>[] }> {
  const walk = await walkTab(fetchPage, group, "", opts);
  const items = walk.users
    .map((u) => toWatchedMember(u, opts.tier))
    .filter((m): m is WatchedMember => m !== null);

  let { complete, problem } = judgeCompleteness(walk);

  // A group always has at least its owner: an empty list is a bad read
  if (!walk.problem && items.length === 0) {
    complete = false;
    problem = { kind: "suspicious", detail: "The member list came back empty" };
  }

  return {
    ok: walk.pagesRead > 0 && items.length > 0,
    complete,
    items,
    pagesRead: walk.pagesRead,
    declaredTotal: walk.declaredTotal,
    declaredAdmins: walk.declaredAdmins,
    problem,
    groupName: walk.groupName,
    ended: walk.ended,
    rawUsers: walk.users,
  };
}

/**
 * Read the pending membership requests. Needs owner or admin access.
 *
 * Skool ignores unknown URL parameters and serves the normal member list,
 * so a variant only counts if its first page is NOT mostly people who are
 * already members. `activeIds` must come from a successful member read.
 */
export async function readPending(
  fetchPage: PageFetcher,
  group: string,
  activeIds: ReadonlySet<string>,
  opts: ReadOptions & { preferredVariant?: string | null } = {}
): Promise<PendingRead & { rawUsers: Record<string, unknown>[]; tried: { variant: string; outcome: string }[] }> {
  const ordered = [...PENDING_VARIANTS].sort(
    (a, b) => Number(b.id === opts.preferredVariant) - Number(a.id === opts.preferredVariant)
  );
  const tried: { variant: string; outcome: string }[] = [];
  let firstProblem: ReadProblem | null = null;

  for (const variant of ordered) {
    const walk = await walkTab(fetchPage, group, variant.query, opts, activeIds);

    if (walk.problem) {
      tried.push({ variant: variant.id, outcome: `error:${walk.problem.kind}` });
      firstProblem ??= walk.problem;
      // Session or network trouble affects every variant: no point trying the next
      if (["no_session", "session_expired", "blocked", "network"].includes(walk.problem.kind)) break;
      continue;
    }

    if (walk.ended === "ignored") {
      tried.push({ variant: variant.id, outcome: "ignored" });
      continue;
    }

    const items = walk.users
      .map((u) => toWatchedPending(u))
      .filter((p): p is WatchedPending => p !== null)
      // Somebody approved between the two reads is a member now, not a request
      .filter((p) => !activeIds.has(p.id));
    // The total on this tab may count members, not requests: do not use it.
    // A repeated page also ends the list: request lists are short, and the
    // worst case of missing a later page is a late alert, never a false one.
    const judged = judgeCompleteness({ ...walk, declaredTotal: null, declaredTotalField: null, declaredAdmins: null });
    const complete = judged.complete || walk.ended === "repeat" || walk.ended === "not_found";
    tried.push({ variant: variant.id, outcome: `accepted:${items.length}` });
    return {
      ok: true,
      complete,
      items,
      pagesRead: walk.pagesRead,
      declaredTotal: null,
      problem: complete ? null : judged.problem,
      groupName: walk.groupName,
      ended: walk.ended,
      variant: variant.id,
      rawUsers: walk.users,
      tried,
    };
  }

  return {
    ok: false,
    complete: false,
    items: [],
    pagesRead: 0,
    declaredTotal: null,
    problem:
      firstProblem ??
      ({
        kind: "pending_unavailable",
        detail:
          "No known URL returns the pending requests (Skool served the normal member list). The account may lack admin access, or Skool changed the page.",
      } as ReadProblem),
    groupName: null,
    variant: null,
    rawUsers: [],
    tried,
  };
}
