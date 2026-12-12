import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describeAnswer, parseChannelList, runInbox, type InboxOptions, type InboxReport } from "../src/core/inbox-runner.js";
import { loadInboxState } from "../src/core/inbox-state.js";
import { FakeCommunity, mention, person, type FakePost } from "./helpers/fake-community.js";
import { startHarness, type Harness } from "./helpers/community-harness.js";

const GROUP = "grupo-de-prueba";
const G = ["-g", GROUP];
const BASE = Date.parse("2026-12-14T15:00:00.000Z");
const T = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();

/**
 * A community that has not opened yet, answering the way the live site did
 * on 2026-12-12: the owner alone, two posts of their own, no comments, no
 * private conversations. Nothing to read is not the same as not being able
 * to read. People and texts are invented.
 */
describe("the inbox on an empty community (shapes seen on the live site)", () => {
  let dir: string;
  let site: FakeCommunity;
  let clock: number;
  const saved = process.env.SKOOL_CLI_DATA_DIR;
  const owner = person(1);
  const ana = person(2);
  const beto = person(3);
  let rules: FakePost;
  let hello: FakePost;

  const run = (options: Partial<InboxOptions> = {}): Promise<InboxReport> => {
    clock += 15 * 60_000;
    return runInbox(
      {
        fetchPage: site.fetchPage,
        apiGet: site.apiGet,
        checkSession: site.checkSession,
        getSelfId: () => site.owner.id,
        now: () => new Date(clock),
        sleep: async () => {},
      },
      { group: GROUP, minGapMs: 0, ...options }
    );
  };
  const now = (minutes = 0) => new Date(clock + minutes * 60_000).toISOString();
  const ids = (report: InboxReport) => report.items.map((i) => i.id);
  const postPagesRead = (from: number) =>
    site.requests.slice(from).filter((r) => site.posts.some((p) => r.url.endsWith(`/${p.slug}`))).length;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-empty-"));
    process.env.SKOOL_CLI_DATA_DIR = dir;
    site = new FakeCommunity().asSeenLive();
    clock = BASE;
    rules = site.addPost(owner, "Reglas del grupo", "Léelas antes de publicar", T(-3000), { pinned: true });
    hello = site.addPost(owner, "Bienvenidos", "Abrimos el lunes", T(-600));
    site.addNotification("complete-profile", "/settings", T(-500));
    site.addNotification("new-post-user-following", "/otro-grupo/una-publicacion", T(-400));
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.SKOOL_CLI_DATA_DIR;
    else process.env.SKOOL_CLI_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("is ok, not degraded: no comments and no conversations are valid empty states", async () => {
    for (const _ of [1, 2, 3]) {
      const report = await run();
      expect(report.status).toBe("ok");
      expect(report.error).toBeNull();
      expect(report.items).toEqual([]);
      for (const source of ["feed", "threads", "notifications", "messages"] as const) {
        expect(report.sources[source]).toEqual({ ok: true, skipped: false, problem: null });
      }
      // The feed, the notifications and the list of conversations: nothing else was asked for
      expect(report.requests).toBe(3);
    }
  });

  it.each([{}, { channels: null }, { channels: null, has_more: false }, { channels: [] }, { items: [] }])(
    "an answer without conversations (%j) is an empty list",
    async (answer) => {
      site.noChannelsAnswer = answer;
      const report = await run();
      expect(report.status).toBe("ok");
      expect(report.sources.messages).toEqual({ ok: true, skipped: false, problem: null });
    }
  );

  it("finds the first comment and the first private message when they arrive", async () => {
    expect((await run()).status).toBe("ok");
    const comment = site.addComment(hello, ana, `Hola ${mention(owner)}, ¿a qué hora abren?`, now(5));
    const dm = site.addMessage(beto, beto, "Hola, una consulta", now(6));
    const report = await run();
    expect(report.status).toBe("ok");
    expect(ids(report).sort()).toEqual([`comment:${comment.id}`, `dm:${dm}`].sort());
    expect(report.items.find((i) => i.type === "comment")).toMatchObject({ toMe: true, mentionsMe: true });
    // From here on the feed is known to show the comment fields
    expect(loadInboxState(GROUP)?.feedCommentFieldsSeenAt).toBeTruthy();
    expect(loadInboxState(GROUP)?.posts[hello.id]).toMatchObject({ commentCount: 1, dirty: false });
  });

  it("notices the first comment on a new post of a member", async () => {
    await run();
    const post = site.addPost(ana, "Mi primera duda", "¿Dónde descargo el EA?", now(2));
    let report = await run();
    expect(ids(report)).toEqual([`post:${post.id}`]);
    const comment = site.addComment(post, beto, "En el aula, módulo 1", now(3));
    report = await run();
    expect(ids(report)).toEqual([`post:${post.id}`, `comment:${comment.id}`]);
    expect(report.status).toBe("ok");
  });

  describe("while it is not proven where Skool puts the comment count", () => {
    it("a post that changed without saying anything about comments is read once", async () => {
      await run();
      // An edit or a like: the post changes, there is still no comment
      site.touch(hello, now(4));
      let before = site.requests.length;
      let report = await run();
      expect(postPagesRead(before)).toBe(1);
      expect(report.status).toBe("ok");
      expect(report.items).toEqual([]);
      // Nothing changed since: it is not read again
      before = site.requests.length;
      report = await run();
      expect(postPagesRead(before)).toBe(0);
      expect(report.status).toBe("ok");
    });

    it("still finds comments if the feed carries them under names this program does not know, and says so", async () => {
      site.feedRenamesCommentFields = true;
      expect((await run()).status).toBe("ok");
      const comment = site.addComment(hello, ana, "Primer comentario", now(5));
      const report = await run();
      // Found, because the post changed
      expect(ids(report)).toEqual([`comment:${comment.id}`]);
      // And now there is proof that the feed hides the count: that IS a changed structure
      expect(report.status).toBe("degraded");
      expect(report.sources.threads.problem).toMatchObject({ kind: "structure_changed" });
      expect(report.sources.threads.problem?.detail).toContain("even for 1 post(s) that have comments");
      expect(report.sources.threads.problem?.detail).toContain("skool inbox-doctor --shape");
      // A second comment is found the same way
      const second = site.addComment(hello, beto, "Segundo comentario", now(20));
      expect(ids(await run())).toEqual([`comment:${comment.id}`, `comment:${second.id}`]);
    });

    it("a new post of a member is read once, in case it already has comments", async () => {
      site.feedRenamesCommentFields = true;
      await run();
      const post = site.addPost(ana, "Pregunta rápida", "¿Funciona en demo?", now(2));
      const comment = site.addComment(post, beto, "Sí, funciona", now(3));
      const report = await run();
      expect(ids(report)).toEqual([`post:${post.id}`, `comment:${comment.id}`]);
    });
  });

  describe("once the feed has shown a comment count", () => {
    beforeEach(async () => {
      await run();
      site.addComment(rules, ana, "Entendido", now(2));
      await run();
      expect(loadInboxState(GROUP)?.feedCommentFieldsSeenAt).toBeTruthy();
    });

    it("silence means zero: a post that only changed is not read", async () => {
      site.touch(hello, now(4));
      const before = site.requests.length;
      const report = await run();
      expect(postPagesRead(before)).toBe(0);
      expect(report.status).toBe("ok");
    });

    it("a post whose comments were all deleted goes back to zero, and its next comment is noticed", async () => {
      site.removeComment(rules, rules.comments[0]);
      expect((await run()).status).toBe("ok");
      expect(loadInboxState(GROUP)?.posts[rules.id]).toMatchObject({ commentCount: 0 });
      const again = site.addComment(rules, beto, "Otra vez por aquí", now(5));
      expect(ids(await run())).toContain(`comment:${again.id}`);
    });
  });

  describe("what is NOT an empty state", () => {
    it("conversations under another name, or of another type", async () => {
      site.noChannelsAnswer = { chats: [{ id: "x" }] };
      let report = await run();
      expect(report.status).toBe("degraded");
      expect(report.sources.messages.problem).toMatchObject({ kind: "structure_changed" });
      expect(report.sources.messages.problem?.detail).toContain('a list called "chats"');

      site.noChannelsAnswer = { channels: "ninguna" };
      report = await run();
      expect(report.sources.messages.problem?.detail).toContain('"channels" as string');
    });

    it("no list of conversations for an account that had conversations before", async () => {
      const dm = site.addMessage(beto, beto, "Hola", T(-100));
      expect((await run()).status).toBe("ok");
      // The list disappears (the conversation is still there, Skool just stops sending it)
      site.channels = [];
      const report = await run();
      expect(report.status).toBe("degraded");
      expect(report.sources.messages.problem).toMatchObject({ kind: "structure_changed" });
      expect(report.sources.messages.problem?.detail).toContain("had conversations before");
      expect(report.sources.messages.problem?.detail).toContain("{ } (an empty object)");
      expect(dm).toBeTruthy();
    });
  });

  it("parseChannelList and describeAnswer: names and types only, never values", () => {
    expect(parseChannelList({})).toEqual({ kind: "none" });
    expect(parseChannelList({ channels: null })).toEqual({ kind: "none" });
    expect(parseChannelList({ channels: [], other: [] })).toEqual({ kind: "list", channels: [] });
    expect(parseChannelList({ channels: {} }).kind).toBe("unknown");
    expect(describeAnswer({ channels: null, has_more: false, total: 0, next: "secreto", list: [1, 2] })).toBe(
      "{ channels: null, has_more: boolean, total: number, next: string, list: list(2) }"
    );
  });
});

describe("skool inbox-doctor and whoami on the live shapes (command level)", () => {
  let h: Harness;
  const owner = person(1);
  const ana = person(2);
  const beto = person(3);
  const at = (minutes: number) => new Date(h.now() + minutes * 60_000).toISOString();
  const checkOf = (doc: any, name: string) => doc.checks.find((c: any) => c.name === name);

  beforeEach(() => {
    h = startHarness();
    h.site.asSeenLive();
    h.site.addPost(owner, "Reglas del grupo", "Léelas antes de publicar", at(-3000), { pinned: true });
    h.site.addPost(owner, "Bienvenidos", "Abrimos el lunes", at(-600));
    h.site.addNotification("complete-profile", "/settings", at(-500));
  });

  afterEach(() => h.teardown());

  it("inbox-doctor: an empty community is 'no data to check', not FAIL, and exits 0", async () => {
    const run = await h.cli("inbox-doctor", [...G, "--json", "--shape"]);
    expect(run.code).toBe(0);
    expect(run.doc).toMatchObject({ ok: true, notChecked: ["feed", "messages"], requests: 4 });

    expect(checkOf(run.doc, "feed")).toMatchObject({
      status: "no_data",
      ok: true,
      problem: null,
      facts: { posts: 2, pinned: 1, withCommentCount: 0, withLastCommentTime: 0, withUpdatedAt: 2, withAuthorId: 2, ownPosts: 2 },
    });
    expect(checkOf(run.doc, "feed").note).toContain("That counts as zero comments");
    expect(checkOf(run.doc, "conversation")).toMatchObject({
      status: "ok",
      facts: { declaredComments: 0, readComments: 0, complete: true, via: "page", commentCountField: "comments" },
    });
    expect(checkOf(run.doc, "conversation").note).toContain("not checked yet");
    expect(checkOf(run.doc, "notifications")).toMatchObject({ status: "ok" });
    // The shape of the answer is told, with names and types only
    expect(checkOf(run.doc, "messages")).toMatchObject({
      status: "no_data",
      ok: true,
      problem: null,
      facts: { conversations: 0, answerShape: "{ } (an empty object)" },
    });
    expect(checkOf(run.doc, "messages").note).toContain("Skool sent no list at all");

    const human = await h.cli("inbox-doctor", G);
    expect(human.code).toBe(0);
    expect(human.out).toContain("N/A  feed");
    expect(human.out).toContain("N/A  messages");
    expect(human.out).toContain("OK   conversation");
    expect(human.out).not.toContain("FAIL");
    expect(human.out).toContain("No data yet to check: feed, messages (N/A above; not a failure)");
    expect(human.out).toContain("answerShape: { } (an empty object)");

    // And the inbox itself agrees: ok
    const inbox = await h.cli("inbox", [...G, "--json"]);
    expect(inbox.code).toBe(0);
    expect(inbox.doc.status).toBe("ok");
  });

  it("inbox-doctor: with a comment it says which fields carry the count and the time", async () => {
    const post = h.site.posts[1];
    h.site.addComment(post, ana, "Hola", at(-100));
    const run = await h.cli("inbox-doctor", [...G, "--json"]);
    expect(run.code).toBe(0);
    expect(checkOf(run.doc, "feed")).toMatchObject({
      status: "ok",
      facts: { withCommentCount: 1, withLastCommentTime: 1, commentCountField: "comments", lastCommentField: "lastComment" },
    });
    expect(checkOf(run.doc, "conversation")).toMatchObject({ status: "ok", facts: { declaredComments: 1, readComments: 1 } });
    expect(run.doc.notChecked).toEqual(["messages"]);
  });

  it("inbox-doctor: comments that the feed does not show under a known name ARE a failure", async () => {
    h.site.feedRenamesCommentFields = true;
    h.site.addComment(h.site.posts[1], ana, "Hola", at(-100));
    const run = await h.cli("inbox-doctor", [...G, "--json", "--shape"]);
    expect(run.code).toBe(2);
    expect(checkOf(run.doc, "feed")).toMatchObject({ status: "fail", ok: false, problem: { kind: "structure_changed" } });
    expect(checkOf(run.doc, "feed").problem.detail).toContain("even for a post that has 1 comment(s)");
    // The shape lets the new names be found without showing any value
    const paths = checkOf(run.doc, "feed").shape.map((f: any) => f.path);
    expect(paths).toContain("post.metadata.numReplies");
    expect(paths).toContain("post.user.firstName");
    expect(JSON.stringify(run.doc)).not.toContain(ana.firstName);
  });

  describe("with the session of another account (Skool shows the group's public page)", () => {
    beforeEach(() => {
      h.site.mode = "not_a_member";
      h.site.sessionValid = "valid";
    });

    it("whoami: the session is active, but this account cannot see the group", async () => {
      const run = await h.cli("whoami", G);
      expect(run.code).toBe(1);
      expect(run.out).toContain(`FAIL: Session is active, but this account cannot see the group "${GROUP}"`);
      expect(run.out).toContain("Sign in with the account that owns the group (skool login --force)");
      expect(run.out).not.toContain("OK:");
      expect(h.seen.every((r) => r.method === "GET")).toBe(true);

      const json = await h.cli("whoami", [...G, "--json"]);
      expect(json.code).toBe(1);
      expect(json.doc).toMatchObject({ ok: false, code: "no_access", session: "valid", seesGroup: false });
    });

    it("inbox-doctor says no_access, like the watcher, and what to do", async () => {
      const run = await h.cli("inbox-doctor", [...G, "--json"]);
      expect(run.code).toBe(2);
      expect(checkOf(run.doc, "feed")).toMatchObject({ status: "fail", problem: { kind: "no_access" } });
      expect(checkOf(run.doc, "feed").problem.detail).toContain("Sign in with the account that owns the group (skool login --force)");
      // It does not go on to read the other account's notifications and messages
      expect(run.doc.checks.map((c: any) => c.name)).toEqual(["session", "feed"]);
    });

    it("inbox fails with no_access and a hint to sign in with the owner's account", async () => {
      const run = await h.cli("inbox", [...G, "--json"]);
      expect(run.code).toBe(2);
      expect(run.doc).toMatchObject({ status: "failed", error: { code: "no_access" } });
      expect(run.doc.error.hint).toContain("sign in with the account that owns the group");
      expect(run.doc.error.hint).toContain("skool login --force");
    });
  });

  describe("whoami", () => {
    it("ok: the session is active and the account sees the group", async () => {
      const run = await h.cli("whoami", G);
      expect(run.code).toBe(0);
      expect(run.out.trim()).toBe(`OK: Session is active, and this account can see the group "${GROUP}".`);
      // One check of the session and the group page, with the saved session
      expect(h.seen.map((r) => new URL(r.url).pathname)).toEqual(["/self", `/${GROUP}`]);
      expect(h.seen.every((r) => r.cookie?.startsWith("auth_token="))).toBe(true);
    });

    it("says whether the account is an admin when the page tells", async () => {
      h.site.isAdmin = true;
      expect((await h.cli("whoami", G)).out).toContain("as an admin.");
      h.site.isAdmin = false;
      const run = await h.cli("whoami", [...G, "--json"]);
      expect(run.code).toBe(0);
      expect(run.doc).toMatchObject({ ok: true, code: "ok", session: "valid", seesGroup: true, isAdmin: false });
      // Counts and codes only: not even the group's display name
      expect(run.out).not.toContain("Grupo de Prueba");
    });

    it("an expired session is told apart from a wrong account", async () => {
      h.site.mode = "not_a_member";
      h.site.sessionValid = "expired";
      const run = await h.cli("whoami", [...G, "--json"]);
      expect(run.code).toBe(1);
      expect(run.doc).toMatchObject({ ok: false, code: "session_expired", session: "expired", seesGroup: null });
      expect(run.doc.message).toBe("Session expired. Run: skool login");
      // The group page was not even asked for
      expect(h.seen.map((r) => new URL(r.url).pathname)).toEqual(["/self"]);
    });

    it("no saved session, a group that does not exist, and a firewall each get their own answer", async () => {
      let run = await h.cli("whoami", ["-g", "grupo-que-no-existe", "--json"]);
      expect(run.code).toBe(1);
      expect(run.doc).toMatchObject({ code: "not_found", session: "valid", seesGroup: false });
      expect(run.doc.message).toContain('no group called "grupo-que-no-existe"');

      h.site.mode = "firewall";
      run = await h.cli("whoami", [...G, "--json"]);
      expect(run.code).toBe(1);
      expect(run.doc).toMatchObject({ code: "blocked", seesGroup: null });
      expect(run.doc.message).toContain("could not be checked");

      rmSync(join(h.dir, "auth-state.json"));
      const before = h.seen.length;
      run = await h.cli("whoami", [...G, "--json"]);
      expect(run.code).toBe(1);
      expect(run.doc).toMatchObject({ code: "no_session", session: "none" });
      expect(h.seen.length).toBe(before);
    });
  });
});
