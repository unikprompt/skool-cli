/**
 * Two different questions that `skool whoami` used to answer as one:
 *
 *   1. Does Skool still accept the saved session?
 *   2. Can the account of that session see THIS group?
 *
 * A session of another Skool account is perfectly active and still sees
 * nothing of the group (Skool shows it the group's public page). Read-only:
 * one API call and one page, with the saved session, no browser.
 */

import { SKOOL_BASE_URL } from "./config.js";
import type { PageFetcher } from "./page-fetch.js";
import { parseFeedPage, rec } from "./skool-threads.js";
import { explainWrongPage, WRONG_ACCOUNT_ADVICE, type SessionState } from "./wrong-page.js";

export type GroupAccessCode =
  | "ok"
  | "no_session"
  | "session_expired"
  /** The session is active, but its account cannot see the group */
  | "no_access"
  /** No group with that name */
  | "not_found"
  | "blocked"
  | "network"
  | "http_error"
  | "structure_changed";

export interface GroupAccess {
  ok: boolean;
  code: GroupAccessCode;
  /** What Skool says about the saved session ("none": there is no saved session) */
  session: SessionState | "none";
  /** Whether this account can open the group; null when it could not be found out */
  seesGroup: boolean | null;
  /** Whether the account administers the group, when the page says so */
  isAdmin: boolean | null;
  groupName: string | null;
  /** One line for a person */
  message: string;
}

export interface GroupAccessDeps {
  hasSavedSession: () => boolean;
  checkSession: () => Promise<SessionState>;
  fetchPage: PageFetcher;
}

export async function checkGroupAccess(deps: GroupAccessDeps, group: string, baseUrl = SKOOL_BASE_URL): Promise<GroupAccess> {
  const answer = (
    code: GroupAccessCode,
    session: GroupAccess["session"],
    seesGroup: boolean | null,
    message: string,
    more: Partial<GroupAccess> = {}
  ): GroupAccess => ({ ok: code === "ok", code, session, seesGroup, isAdmin: null, groupName: null, message, ...more });

  if (!deps.hasSavedSession()) {
    return answer("no_session", "none", null, "No saved Skool session on this machine. Run: skool login");
  }
  const session = await deps.checkSession();
  if (session === "expired") {
    return answer("session_expired", session, null, "Session expired. Run: skool login");
  }
  const sessionSays = session === "valid" ? "Session is active" : "The session could not be checked";

  const page = await deps.fetchPage(`${baseUrl}/${encodeURIComponent(group)}`);
  if (!page.ok) {
    if (page.kind === "no_session") {
      return answer("no_session", "none", null, "No saved Skool session on this machine. Run: skool login");
    }
    if (page.kind === "http_error" && page.status === 404) {
      return answer(
        "not_found",
        session,
        false,
        `${sessionSays}, but Skool has no group called "${group}". Check the group name: it is the last part of the group's address.`
      );
    }
    const why =
      page.kind === "blocked"
        ? "Skool's firewall refused the group page. Wait 15 minutes and try again"
        : page.kind === "network"
          ? "Skool could not be reached. Check the internet connection"
          : page.kind === "no_next_data"
            ? "the group page came in a shape this program does not know"
            : `Skool answered the group page with an error (${page.detail})`;
    return answer(
      page.kind === "no_next_data" ? "structure_changed" : page.kind,
      session,
      null,
      `${sessionSays}, but whether this account can see the group "${group}" could not be checked: ${why}.`
    );
  }

  const feed = parseFeedPage(page.data, group);
  if (feed.kind === "feed") {
    const admin = rec(rec(page.data.props).pageProps).isAdmin;
    const isAdmin = typeof admin === "boolean" ? admin : null;
    const role = isAdmin === null ? "" : isAdmin ? " as an admin" : " as a member, not as an admin";
    return answer("ok", session, true, `Session is active, and this account can see the group "${group}"${role}.`, {
      isAdmin,
      groupName: feed.groupName,
    });
  }

  // Not the community: the same diagnosis the watcher and the inbox give
  const problem = await explainWrongPage("the community", feed.looksLike, feed.route, async () => session);
  if (problem.kind === "no_access") {
    return answer(
      "no_access",
      session,
      false,
      `Session is active, but this account cannot see the group "${group}": Skool showed its public page. The saved session is of another account, or the group name is wrong. ${WRONG_ACCOUNT_ADVICE}.`
    );
  }
  return answer(problem.kind, session, problem.kind === "structure_changed" ? null : false, `${problem.detail}.${problem.kind === "session_expired" ? " Run: skool login" : ""}`);
}
