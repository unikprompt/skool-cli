/**
 * One diagnosis, shared by the watcher and the inbox, for the moment Skool
 * answers a request for a group page with something else: the login page,
 * the group's public ("about") page, or a page this program does not know.
 *
 * Seen on the real site (2026-12-12): a valid session of an account that is
 * NOT in the group gets the group's public page. That is `no_access`, and
 * the fix is to sign in with the right account; it is not an expired
 * session.
 */

export type SessionState = "valid" | "expired" | "unknown";
export type SessionChecker = () => Promise<SessionState>;

export type WrongPageLooks = "login" | "about" | "other";

export interface WrongPageProblem {
  kind: "session_expired" | "no_access" | "structure_changed";
  detail: string;
}

/** What to do when the saved session is of an account that cannot see the group */
export const WRONG_ACCOUNT_ADVICE =
  "Sign in with the account that owns the group (skool login --force) and check the group name";

/**
 * A page loaded but is not what was asked for: say why.
 *
 * @param what What was expected, as it reads after "instead of" ("the member list")
 */
export async function explainWrongPage(
  what: string,
  looksLike: WrongPageLooks,
  route: string,
  checkSession?: SessionChecker
): Promise<WrongPageProblem> {
  const session = checkSession ? await checkSession() : "unknown";
  if (session === "expired") {
    return { kind: "session_expired", detail: "Skool no longer accepts the saved session" };
  }
  if (looksLike === "other") {
    return {
      kind: "structure_changed",
      detail: `The page has no ${what.replace(/^(the|a) /, "")} (route ${route || "unknown"}); Skool may have changed it, or it does not exist`,
    };
  }
  const shown = looksLike === "login" ? "the login page" : "the group's public page";
  if (session === "valid") {
    return {
      kind: "no_access",
      detail: `Skool showed ${shown} instead of ${what}: the session is active, but it is of an account that cannot see this group. ${WRONG_ACCOUNT_ADVICE}`,
    };
  }
  // The session could not be checked: go by what the page looks like
  return {
    kind: "session_expired",
    detail: `Skool showed ${shown} instead of ${what}, and the session could not be checked: it probably expired (or this account cannot see the group)`,
  };
}
