import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { listInbox, runInbox, type InboxOptions, type InboxReport } from "../src/core/inbox-runner.js";
import {
  acquireInboxLock,
  inboxStatePath,
  loadInboxState,
  markDone,
  saveInboxState,
} from "../src/core/inbox-state.js";
import { FakeCommunity, fullName, mention, person, type FakePost } from "./helpers/fake-community.js";

const GROUP = "grupo-de-prueba";
const BASE = Date.parse("2026-12-14T15:00:00.000Z");
/** A moment, in minutes from the start of the test */
const T = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();

describe("the inbox", () => {
  let dir: string;
  let site: FakeCommunity;
  let clock: number;
  let logs: string[];
  const saved = process.env.SKOOL_CLI_DATA_DIR;
  const owner = person(1);
  const ana = person(2);
  const beto = person(3);

  /** One run. Each call happens at `atMinute` (default: 15 minutes after the previous one). */
  const run = (options: Partial<InboxOptions> = {}, atMinute?: number): Promise<InboxReport> => {
    clock = atMinute !== undefined ? BASE + atMinute * 60_000 : clock + 15 * 60_000;
    return runInbox(
      {
        fetchPage: site.fetchPage,
        apiGet: site.apiGet,
        checkSession: site.checkSession,
        getSelfId: () => site.owner.id,
        now: () => new Date(clock),
        log: (line) => logs.push(line),
        sleep: async () => {},
      },
      { group: GROUP, minGapMs: 0, ...options }
    );
  };
  const done = (ids: string[]) => {
    const state = loadInboxState(GROUP);
    if (!state) throw new Error("no state");
    const result = markDone(state, ids, new Date(clock));
    saveInboxState(state);
    return result;
  };
  const ids = (report: InboxReport) => report.items.map((i) => i.id);

  let welcome: FakePost;
  let question: FakePost;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-inbox-"));
    process.env.SKOOL_CLI_DATA_DIR = dir;
    site = new FakeCommunity();
    clock = BASE;
    logs = [];
    // A community that already has a past
    welcome = site.addPost(owner, "Bienvenida", "Preséntate aquí", T(-3000), { pinned: true });
    site.addComment(welcome, ana, "Hola a todos", T(-2900));
    question = site.addPost(ana, "Duda con el broker", "¿Cuál usan?", T(-600));
    site.addComment(question, beto, "Yo uso uno de prueba", T(-500));
    site.addMessage(ana, ana, "Hola, una consulta vieja", T(-400));
    site.addMessage(ana, owner, "Claro, dime", T(-390));
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.SKOOL_CLI_DATA_DIR;
    else process.env.SKOOL_CLI_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes a starting point on the first run: nothing that was already there is handed over", async () => {
    const first = await run();
    expect(first).toMatchObject({
      schemaVersion: 1,
      group: GROUP,
      groupName: "Grupo de Prueba",
      status: "ok",
      error: null,
      firstRun: true,
      items: [],
    });
    expect(first.counts).toMatchObject({ waiting: 0, new: 0 });
    expect(first.sources.feed.ok && first.sources.notifications.ok && first.sources.messages.ok).toBe(true);
    // Feed, notifications, conversations list: nothing else was needed
    expect(first.requests).toBe(3);
    expect(statSync(inboxStatePath(GROUP)).mode & 0o777).toBe(0o600);
    expect(site.writes()).toEqual([]);

    const second = await run();
    expect(second).toMatchObject({ status: "ok", firstRun: false, items: [] });
  });

  it("hands over a new post, a new comment, a reply, a mention and a private message, each with what is needed to answer", async () => {
    await run();
    const mine = site.addComment(question, owner, "Yo recomiendo comparar comisiones", T(20));
    const post = site.addPost(beto, "Mi primer resultado", "Les cuento cómo me fue", T(21));
    const comment = site.addComment(welcome, beto, "Soy Beto, encantado", T(22));
    const reply = site.addComment(question, ana, "Gracias, ¿y el apalancamiento?", T(23), mine);
    const called = site.addComment(question, beto, `Yo creo que ${mention(owner)} lo explica en el curso`, T(24));
    const dm = site.addMessage(ana, ana, "¿Me puedes ayudar con la instalación?", T(25));

    const report = await run();
    expect(report.status).toBe("ok");
    expect(report.counts).toMatchObject({
      waiting: 5,
      new: 5,
      byType: { post: 1, comment: 2, reply: 1, dm: 1 },
      mentions: 1,
    });
    // Oldest first; the owner's own comment is not an item
    expect(ids(report)).toEqual([`post:${post.id}`, `comment:${comment.id}`, `comment:${reply.id}`, `comment:${called.id}`, `dm:${dm}`]);

    const [p, c, r, m, d] = report.items;
    expect(p).toMatchObject({
      type: "post",
      author: { id: beto.id, name: fullName(beto), handle: beto.handle },
      text: "Les cuento cómo me fue",
      url: `https://www.skool.com/${GROUP}/${post.slug}`,
      createdAt: T(21),
      context: { post: { id: post.id, title: "Mi primer resultado" } },
      replyTo: { postId: post.id, parentId: post.id, mention: null },
    });
    expect(c).toMatchObject({
      type: "comment",
      toMe: true, // a comment on the owner's post
      mentionsMe: false,
      text: "Soy Beto, encantado",
      url: `https://www.skool.com/${GROUP}/${welcome.slug}?p=${comment.id.slice(0, 8)}`,
      context: { post: { title: "Bienvenida", author: { id: owner.id } }, parent: null },
      replyTo: { postId: welcome.id, parentId: comment.id, mention: null },
    });
    expect(r).toMatchObject({
      type: "reply",
      toMe: true, // a reply to the owner's comment
      author: { id: ana.id },
      context: {
        post: { title: "Duda con el broker" },
        parent: { id: mine.id, author: { id: owner.id }, text: "Yo recomiendo comparar comisiones" },
        thread: [{ id: mine.id, text: "Yo recomiendo comparar comisiones" }],
      },
      // An answer hangs from the first-level comment, mentioning the person answered
      replyTo: { postId: question.id, parentId: mine.id, mention: mention(ana) },
    });
    expect(m).toMatchObject({
      type: "comment",
      mentionsMe: true,
      toMe: false,
      text: `Yo creo que @${fullName(owner)} lo explica en el curso`,
    });
    expect(d).toMatchObject({
      type: "dm",
      toMe: true,
      author: { id: ana.id, name: fullName(ana) },
      text: "¿Me puedes ayudar con la instalación?",
      url: `https://www.skool.com/chat?ch=${site.channelWith(ana).id}`,
      replyTo: null,
    });
    expect(d.context.conversation?.previous.map((x) => [x.fromMe, x.text])).toEqual([
      [false, "Hola, una consulta vieja"],
      [true, "Claro, dime"],
    ]);
    expect(site.maxConcurrent).toBe(1);
    expect(site.writes()).toEqual([]);
  });

  it("never delivers twice and never loses: items wait until marked done, across restarts", async () => {
    await run();
    const a = site.addComment(question, beto, "Primera novedad", T(20));
    const first = await run();
    expect(ids(first)).toEqual([`comment:${a.id}`]);
    expect(first.counts.new).toBe(1);

    // Looking again does not mark anything: the item is still there, and is not "new" any more
    const again = await run();
    expect(ids(again)).toEqual([`comment:${a.id}`]);
    expect(again.counts).toMatchObject({ waiting: 1, new: 0 });

    // Looking without touching Skool gives the same list
    const before = site.requests.length;
    const peek = listInbox(GROUP, new Date(clock));
    expect(peek.status).toBe("not_fetched");
    expect(ids(peek)).toEqual([`comment:${a.id}`]);
    expect(site.requests.length).toBe(before);

    const b = site.addComment(question, ana, "Segunda novedad", T(50));
    const third = await run();
    expect(ids(third)).toEqual([`comment:${a.id}`, `comment:${b.id}`]);
    expect(third.counts.new).toBe(1);

    expect(done([`comment:${a.id}`, "comment:no-existe"])).toEqual({
      marked: [`comment:${a.id}`],
      already: [],
      unknown: ["comment:no-existe"],
    });
    expect(done([`comment:${a.id}`]).already).toEqual([`comment:${a.id}`]);
    const fourth = await run();
    expect(ids(fourth)).toEqual([`comment:${b.id}`]);
    done([`comment:${b.id}`]);
    expect((await run()).items).toEqual([]);
  });

  it("can start from a while back with --since, instead of from now", async () => {
    const recent = site.addComment(question, beto, "De hace dos horas", T(-120));
    const report = await run({ sinceMs: 24 * 3_600_000 });
    expect(report.firstRun).toBe(true);
    // The post is from 10 hours ago and its two comments too; the 50-hour-old welcome is not
    expect(report.items.map((i) => i.type)).toEqual(["post", "comment", "dm", "comment"]);
    expect(ids(report)).toContain(`comment:${recent.id}`);
    expect(ids(report)).toContain(`post:${question.id}`);
    expect(report.items.some((i) => i.context.post?.title === "Bienvenida")).toBe(false);
    // The owner's own message is context, not an item
    expect(report.items.filter((i) => i.type === "dm")).toHaveLength(1);
  });

  it("gives each comment the earlier comments of its thread as context", async () => {
    await run();
    const top = site.addComment(question, beto, "Abro un hilo", T(20));
    site.addComment(question, ana, "Primera respuesta", T(21), top);
    const last = site.addComment(question, beto, "Segunda respuesta", T(22), top);
    const report = await run();
    const item = report.items.find((i) => i.id === `comment:${last.id}`);
    expect(item?.context.thread?.map((x) => x.text)).toEqual(["Abro un hilo", "Primera respuesta"]);
    expect(item?.context.parent).toMatchObject({ id: top.id });
    expect(item?.replyTo).toEqual({ postId: question.id, parentId: top.id, mention: mention(beto) });
  });

  it("reads at most a few conversations per run and leaves the rest for the next, losing none", async () => {
    const posts = Array.from({ length: 12 }, (_, i) => site.addPost(ana, `Tema ${i}`, "texto", T(-200 + i)));
    await run({ maxFeedPages: 5 });
    const added = posts.map((p, i) => site.addComment(p, beto, `Novedad ${i}`, T(20 + i)));

    const first = await run({ maxFeedPages: 5, maxThreads: 8 });
    expect(first.status).toBe("degraded");
    expect(first.counts).toMatchObject({ new: 8, deferredThreads: 4 });

    const second = await run({ maxFeedPages: 5, maxThreads: 8 });
    expect(second.status).toBe("ok");
    expect(second.counts).toMatchObject({ new: 4, waiting: 12, deferredThreads: 0 });
    expect(new Set(ids(second))).toEqual(new Set(added.map((c) => `comment:${c.id}`)));
  });

  it("stops at its request budget and picks up where it left off", async () => {
    const posts = Array.from({ length: 6 }, (_, i) => site.addPost(ana, `Tema ${i}`, "texto", T(-200 + i)));
    await run({ maxFeedPages: 5 });
    posts.forEach((p, i) => site.addComment(p, beto, `Novedad ${i}`, T(20 + i)));

    const seen = new Set<string>();
    let total = 0;
    for (let i = 0; i < 6; i++) {
      const before = site.requests.length;
      const report = await run({ maxFeedPages: 5, budget: 5 });
      expect(site.requests.length - before).toBeLessThanOrEqual(5);
      total += report.counts.new;
      ids(report).forEach((id) => seen.add(id));
      if (report.status === "ok") break;
    }
    expect(seen.size).toBe(6);
    expect(total).toBe(6);
  });

  it("finds comments through notifications when the feed does not say which posts have news", async () => {
    site.countField = null;
    site.lastCommentField = null;
    // Posts that say nothing about comments are not a problem by themselves:
    // that is also what a community without comments looks like
    const first = await run();
    expect(first.status).toBe("ok");

    const comment = site.addComment(welcome, beto, `Una pregunta para ${mention(owner)}`, T(20));
    site.addNotification("mention-comment", site.commentLink(welcome, comment), T(20));
    site.addNotification("upvote-post", `/${GROUP}/${question.slug}`, T(21));
    const report = await run();
    expect(ids(report)).toEqual([`comment:${comment.id}`]);
    expect(report.items[0]).toMatchObject({ mentionsMe: true, toMe: true });
    // Only the conversation the notification pointed at was read
    expect(site.requests.filter((r) => r.url.includes(question.slug))).toEqual([]);
    // Now there is proof: a post with comments that the feed says nothing about
    expect(report.status).toBe("degraded");
    expect(report.sources.threads.problem).toMatchObject({ kind: "structure_changed" });
  });

  it("follows a notification to a post it had never seen", async () => {
    for (let i = 0; i < 20; i++) site.addPost(ana, `Relleno ${i}`, "texto", T(-100 + i));
    await run({ maxFeedPages: 1 });
    // `question` is beyond the first page of the feed and gets a comment that does not move it up
    site.lastCommentField = null;
    site.countField = null;
    const comment = site.addComment(question, beto, "¿Alguien sigue por aquí?", T(20));
    site.addNotification("comment", site.commentLink(question, comment), T(20));
    const report = await run({ maxFeedPages: 1 });
    expect(ids(report)).toEqual([`comment:${comment.id}`]);
  });

  it("still notices a new comment after another one was deleted", async () => {
    const old = site.addComment(question, beto, "Este se va a borrar", T(-100));
    await run();
    site.removeComment(question, old);
    site.lastCommentField = null; // only the count can tell
    await run();
    const fresh = site.addComment(question, ana, "Comentario nuevo", T(40));
    const report = await run();
    expect(ids(report)).toEqual([`comment:${fresh.id}`]);
  });

  it("forgets a post that was deleted before its comments could be read", async () => {
    await run();
    const gone = site.addPost(beto, "Me arrepentí", "texto", T(20));
    site.addComment(gone, ana, "¿Qué pasó?", T(21));
    site.apiFailOn = {};
    const feedOnly = await run({ maxThreads: 0 });
    expect(feedOnly.counts).toMatchObject({ new: 1, deferredThreads: 1 });
    site.posts = site.posts.filter((p) => p !== gone);
    const report = await run();
    expect(report.status).toBe("ok");
    expect(report.counts.deferredThreads).toBe(0);
  });

  it("reads a long private conversation over several runs and delivers only what is new", async () => {
    for (let i = 0; i < 150; i++) site.addMessage(beto, i % 2 ? owner : beto, `Mensaje viejo ${i}`, T(-2000 + i));
    await run();
    const fresh = site.addMessage(beto, beto, "Mensaje nuevo de verdad", T(20));
    const first = await run();
    expect(first.items).toEqual([]);
    expect(first.sources.messages.problem).toMatchObject({ kind: "partial" });
    const second = await run();
    expect(ids(second)).toEqual([`dm:${fresh}`]);
    expect(second.status).toBe("ok");
    expect((await run()).counts.new).toBe(0);
  });

  it("can leave private messages and notifications unread", async () => {
    await run({ messages: false, notifications: false });
    site.addMessage(ana, ana, "Mensaje que no se debe leer", T(20));
    const report = await run({ messages: false, notifications: false });
    expect(report.items).toEqual([]);
    expect(report.sources.messages.skipped).toBe(true);
    expect(site.requests.some((r) => r.url.includes("chat-channels") || r.url.includes("notifications"))).toBe(false);
  });

  describe("when something goes wrong", () => {
    it("reports an expired session with its code, and does not take the starting point", async () => {
      site.mode = "logged_out";
      site.sessionValid = "expired";
      const failed = await run();
      expect(failed.status).toBe("failed");
      expect(failed.error).toMatchObject({ code: "session_expired" });
      expect(failed.error?.hint).toContain("skool login");
      // It stopped at once: one page and the session check, nothing else
      expect(site.requests.length).toBe(1);

      site.mode = "ok";
      site.sessionValid = "valid";
      const recovered = await run();
      expect(recovered).toMatchObject({ status: "ok", firstRun: true });
    });

    it("names the firewall, the network and a changed page, each with its own code", async () => {
      await run();
      const waiting = site.addComment(question, beto, "Esto ya estaba esperando", T(20));
      await run();

      const code = async () => {
        const r = await run();
        // What was waiting is still handed over, together with the error
        expect(ids(r)).toEqual([`comment:${waiting.id}`]);
        expect(r.status).toBe("failed");
        return r.error?.code;
      };
      site.mode = "firewall";
      expect(await code()).toBe("blocked");
      site.mode = "offline";
      expect(await code()).toBe("network");
      site.mode = "redesigned";
      expect(await code()).toBe("structure_changed");
      site.mode = "http_500";
      expect(await code()).toBe("http_error");

      const state = loadInboxState(GROUP);
      expect(state?.health.feed.consecutiveFailures).toBe(4);
      site.mode = "ok";
      const ok = await run();
      expect(ok.status).toBe("ok");
      expect(loadInboxState(GROUP)?.health.feed.consecutiveFailures).toBe(0);
    });

    it("stops reading when Skool says too many requests, and catches up later", async () => {
      await run();
      const a = site.addComment(question, beto, "Novedad uno", T(20));
      const b = site.addMessage(ana, ana, "Novedad dos", T(21));
      site.apiFailOn = { "/self/notifications": "rate_limited" };
      const limited = await run();
      expect(limited.status).toBe("degraded");
      expect(limited.sources.notifications.problem).toMatchObject({ kind: "rate_limited" });
      // After the refusal it did not keep asking
      expect(limited.sources.messages.skipped).toBe(true);
      expect(limited.items).toEqual([]);

      site.apiFailOn = {};
      const later = await run();
      expect(ids(later)).toEqual([`comment:${a.id}`, `dm:${b}`]);
    });

    it("keeps the rest working when only private messages fail", async () => {
      await run();
      const a = site.addComment(question, beto, "Novedad", T(20));
      site.addMessage(ana, ana, "Mensaje", T(21));
      site.apiFailOn = { "/self/chat-channels": "garbage" };
      const report = await run();
      expect(report.status).toBe("degraded");
      expect(report.sources.messages.problem).toMatchObject({ kind: "structure_changed" });
      expect(ids(report)).toEqual([`comment:${a.id}`]);
    });

    it("marks a conversation it could only read in part, and still delivers what it found", async () => {
      await run();
      site.addComments(question, 40, T(20));
      site.apiFailOn = { "/comments": "http_500" };
      const partial = await run();
      expect(partial.status).toBe("degraded");
      expect(partial.counts).toMatchObject({ new: 10, partialThreads: 1 });
      expect(partial.sources.threads.problem).toMatchObject({ kind: "partial" });

      // The 30 it could not reach are not forgotten: once the rest can be read, they arrive
      site.apiFailOn = {};
      const whole = await run();
      expect(whole.status).toBe("ok");
      expect(whole.counts).toMatchObject({ new: 30, waiting: 40, partialThreads: 0 });
    });

    it("refuses to run over a damaged memory file instead of starting from zero", async () => {
      await run();
      site.addComment(question, beto, "Novedad", T(20));
      await run();
      const path = inboxStatePath(GROUP);
      writeFileSync(path, "{ esto no es JSON");
      rmSync(`${path}.bak`, { force: true });
      const before = site.requests.length;
      const report = await run();
      expect(report).toMatchObject({ status: "state_error", error: { code: "state_error" } });
      expect(site.requests.length).toBe(before);
      expect(readFileSync(path, "utf-8")).toBe("{ esto no es JSON");
      expect(listInbox(GROUP, new Date(clock)).status).toBe("state_error");
    });

    it("recovers from the backup copy when the memory file is damaged", async () => {
      await run();
      const a = site.addComment(question, beto, "Novedad", T(20));
      await run();
      await run(); // the second save leaves a backup that already holds the item
      writeFileSync(inboxStatePath(GROUP), "");
      const report = await run();
      expect(report.status).toBe("ok");
      expect(ids(report)).toEqual([`comment:${a.id}`]);
    });

    it("does not run twice at the same time, in another process or in this one", async () => {
      mkdirSync(join(dir, "inbox"), { recursive: true });
      // Another process holds it
      const lock = join(dir, "inbox", `${GROUP}.lock`);
      writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: BASE + 14 * 60_000, host: hostname() }));
      const report = await run();
      expect(report).toMatchObject({ status: "locked", error: { code: "locked" } });
      expect(site.requests).toEqual([]);
      rmSync(lock);

      // This same process holds it (two calls to the MCP server at once)
      const release = acquireInboxLock(GROUP, new Date(clock));
      expect(release).not.toBeNull();
      expect(acquireInboxLock(GROUP, new Date(clock))).toBeNull();
      expect((await run()).status).toBe("locked");
      release?.();
      expect((await run()).status).toBe("ok");

      // Two runs started together: one works, the other steps aside
      const both = await Promise.all([run({}, 200), run({}, 200)]);
      expect(both.map((r) => r.status).sort()).toEqual(["locked", "ok"]);
    });
  });

  it("writes one log line per run with counts and codes, never names or texts", async () => {
    await run();
    site.addComment(question, beto, "Texto que no debe ir al registro", T(20));
    await run();
    expect(logs).toHaveLength(2);
    const all = logs.join("\n");
    expect(all).toContain("new 1");
    expect(all).not.toContain("Texto que no debe");
    expect(all).not.toContain(beto.firstName);
    expect(existsSync(inboxStatePath(GROUP))).toBe(true);
  });
});
