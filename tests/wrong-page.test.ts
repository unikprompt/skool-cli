import { describe, it, expect } from "vitest";
import { readMembers } from "../src/core/group-reader.js";
import { Pacer } from "../src/core/pacer.js";
import { pacedTransport, readFeedPage, readThread } from "../src/core/thread-reader.js";
import { explainWrongPage, WRONG_ACCOUNT_ADVICE, type SessionState } from "../src/core/wrong-page.js";
import { FakeCommunity, person } from "./helpers/fake-community.js";
import { FakeSkool } from "./helpers/fake-skool.js";

const GROUP = "grupo-de-prueba";

/**
 * The watcher (member list) and the inbox (feed, conversations) meet the
 * same wrong pages. They must call them the same thing: on the real site,
 * with the session of another account, one said `no_access` and the other
 * `session_expired`.
 */
describe("a page that is not the one asked for: one diagnosis for the watcher and the inbox", () => {
  const cases: Array<{ page: "logged_out" | "redesigned"; session: SessionState; kind: string }> = [
    { page: "logged_out", session: "valid", kind: "no_access" },
    { page: "logged_out", session: "expired", kind: "session_expired" },
    { page: "logged_out", session: "unknown", kind: "session_expired" },
    { page: "redesigned", session: "valid", kind: "structure_changed" },
    { page: "redesigned", session: "expired", kind: "session_expired" },
    { page: "redesigned", session: "unknown", kind: "structure_changed" },
  ];

  it.each(cases)("$page page, session $session: both say $kind", async ({ page, session, kind }) => {
    const skool = new FakeSkool();
    skool.addMembers(3);
    skool.mode = page;
    skool.sessionValid = session;
    const members = await readMembers(skool.fetchPage, GROUP, { pageDelayMs: 0, checkSession: skool.checkSession });

    const site = new FakeCommunity();
    const post = site.addPost(person(2), "Un tema", "texto", "2026-12-14T09:00:00.000Z");
    site.mode = page;
    site.sessionValid = session;
    const t = pacedTransport(
      { fetchPage: site.fetchPage, apiGet: site.apiGet, checkSession: site.checkSession },
      new Pacer({ minGapMs: 0, budget: 10, sleep: async () => {} })
    );
    const feed = await readFeedPage(t, GROUP);
    const thread = await readThread(t, GROUP, post.slug);

    expect(members.problem?.kind).toBe(kind);
    expect(feed.ok ? "ok" : feed.problem.kind).toBe(kind);
    expect(thread.ok ? "ok" : thread.problem.kind).toBe(kind);
  });

  it("a valid session on the public or login page is the wrong account, and the advice says so", async () => {
    for (const looks of ["about", "login"] as const) {
      const problem = await explainWrongPage("the member list", looks, "/[group]/about", async () => "valid");
      expect(problem.kind).toBe("no_access");
      expect(problem.detail).toContain("the session is active");
      expect(problem.detail).toContain(WRONG_ACCOUNT_ADVICE);
    }
    expect(WRONG_ACCOUNT_ADVICE).toContain("skool login --force");
  });

  it("without a way to check the session it does not claim more than it knows", async () => {
    const problem = await explainWrongPage("the list of posts", "about", "/[group]/about");
    expect(problem.kind).toBe("session_expired");
    expect(problem.detail).toContain("could not be checked");
    expect(problem.detail).toContain("or this account cannot see the group");
  });
});
