import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fullName, mention, person, type FakeComment, type FakePost } from "./helpers/fake-community.js";
import { startHarness, type Harness } from "./helpers/community-harness.js";

const GROUP = "grupo-de-prueba";
const G = ["-g", GROUP];

/**
 * The real commands, end to end, against the pretend community.
 */
describe("skool inbox / thread / reply (command level)", () => {
  let h: Harness;
  let post: FakePost;
  let top: FakeComment;
  const owner = person(1);
  const ana = person(2);
  const beto = person(3);
  const at = (minutes: number) => new Date(h.now() + minutes * 60_000).toISOString();

  beforeEach(() => {
    h = startHarness();
    post = h.site.addPost(ana, "Duda con el broker", "¿Cuál usan?", at(-600));
    top = h.site.addComment(post, beto, "Yo uso uno de prueba", at(-500));
  });

  afterEach(() => h.teardown());

  /** First run (starting point), then one new reply and one new private message */
  async function withNews() {
    expect((await h.cli("inbox", [...G, "--json"])).code).toBe(0);
    h.advance(15);
    const reply = h.site.addComment(post, ana, `¿Y tú qué opinas, ${mention(owner)}?`, at(-5), top);
    const dm = h.site.addMessage(beto, beto, "Hola, ¿me ayudas?", at(-4));
    return { reply, dm };
  }

  it("inbox --json: one stable document with everything new, read with the saved session and only GETs", async () => {
    const { reply, dm } = await withNews();
    const run = await h.cli("inbox", [...G, "--json"]);
    expect(run.code).toBe(0);
    expect(run.doc).toMatchObject({
      schemaVersion: 1,
      group: GROUP,
      groupName: "Grupo de Prueba",
      status: "ok",
      error: null,
      firstRun: false,
      counts: { waiting: 2, new: 2, byType: { post: 0, comment: 0, reply: 1, dm: 1 }, mentions: 1 },
    });
    expect(run.doc.items.map((i: any) => i.id)).toEqual([`comment:${reply.id}`, `dm:${dm}`]);
    expect(run.doc.items[0]).toMatchObject({
      type: "reply",
      mentionsMe: true,
      author: { name: fullName(ana) },
      text: `¿Y tú qué opinas, @${fullName(owner)}?`,
      context: { post: { title: "Duda con el broker" }, parent: { id: top.id } },
    });
    // Reads only, every one carrying the session cookie, never the password or anything else
    expect(h.seen.every((r) => r.method === "GET")).toBe(true);
    expect(h.seen.every((r) => r.cookie?.startsWith("auth_token="))).toBe(true);
    expect(new Set(h.seen.map((r) => new URL(r.url).host))).toEqual(new Set(["www.skool.com", "api2.skool.com"]));
    // The log has counts, not content
    const log = readFileSync(join(h.dir, "logs", `inbox-${GROUP}.log`), "utf-8");
    expect(log).toContain("new 2");
    expect(log).not.toContain("opinas");
  });

  it("inbox --no-fetch lists what is waiting without touching Skool; inbox-done marks by id", async () => {
    const { reply, dm } = await withNews();
    await h.cli("inbox", [...G, "--json"]);
    const before = h.seen.length;

    const peek = await h.cli("inbox", [...G, "--json", "--no-fetch"]);
    expect(peek.code).toBe(0);
    expect(peek.doc).toMatchObject({ status: "not_fetched", counts: { waiting: 2 } });

    const none = await h.cli("inbox-done", [...G, "--json"]);
    expect(none.code).toBe(1);
    expect(none.doc).toMatchObject({ ok: false, error: { code: "bad_request" } });

    const marked = await h.cli("inbox-done", [`comment:${reply.id}`, "comment:inventado", ...G, "--json"]);
    expect(marked.code).toBe(1);
    expect(marked.doc).toMatchObject({ ok: false, marked: [`comment:${reply.id}`], unknown: ["comment:inventado"], waiting: 1 });

    const rest = await h.cli("inbox-done", ["--all", ...G, "--json"]);
    expect(rest.code).toBe(0);
    expect(rest.doc).toMatchObject({ ok: true, marked: [`dm:${dm}`], waiting: 0 });
    expect(h.seen.length).toBe(before);

    h.advance(15);
    const later = await h.cli("inbox", [...G, "--json"]);
    expect(later.doc.items).toEqual([]);
  });

  it("inbox: an expired session ends with exit code 2 and a code the agent can report", async () => {
    await withNews();
    h.site.mode = "logged_out";
    h.site.sessionValid = "expired";
    const run = await h.cli("inbox", [...G, "--json"]);
    expect(run.code).toBe(2);
    expect(run.doc).toMatchObject({ status: "failed", error: { code: "session_expired" } });
    expect(run.doc.error.hint).toContain("skool login");
    expect(h.site.writes()).toEqual([]);
  });

  it("inbox: without a saved session it says no_session and asks nothing of Skool", async () => {
    rmSync(join(h.dir, "auth-state.json"));
    const run = await h.cli("inbox", [...G, "--json"]);
    expect(run.code).toBe(2);
    expect(run.doc).toMatchObject({ status: "failed", error: { code: "no_session" } });
    expect(h.seen).toEqual([]);
  });

  it("inbox --since and bad options", async () => {
    const run = await h.cli("inbox", [...G, "--json", "--since", "24h"]);
    expect(run.doc).toMatchObject({ firstRun: true, counts: { byType: { post: 1, comment: 1 } } });
    const bad = await h.cli("inbox", [...G, "--json", "--since", "mañana"]);
    expect(bad.code).toBe(1);
  });

  it("thread --json: the whole conversation in reading order", async () => {
    const nested = h.site.addComment(post, ana, "¿Y las comisiones?", at(-400), top);
    const second = h.site.addComment(post, person(4), "Yo otro distinto", at(-300));
    const run = await h.cli("thread", [`https://www.skool.com/${GROUP}/${post.slug}`, ...G, "--json"]);
    expect(run.code).toBe(0);
    expect(run.doc).toMatchObject({
      schemaVersion: 1,
      ok: true,
      complete: true,
      declaredComments: 3,
      readComments: 3,
      post: { id: post.id, title: "Duda con el broker", text: "¿Cuál usan?", author: { name: fullName(ana) } },
    });
    expect(run.doc.comments.map((c: any) => [c.id, c.depth, c.author.name, c.text])).toEqual([
      [top.id, 1, fullName(beto), "Yo uso uno de prueba"],
      [nested.id, 2, fullName(ana), "¿Y las comisiones?"],
      [second.id, 1, fullName(person(4)), "Yo otro distinto"],
    ]);
    expect(run.doc.comments[1].url).toBe(`https://www.skool.com/${GROUP}/${post.slug}?p=${nested.id.slice(0, 8)}`);

    const human = await h.cli("thread", [post.slug, ...G]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("--- 3 comment(s) ---");

    const missing = await h.cli("thread", ["no-existe", ...G, "--json"]);
    expect(missing.code).toBe(1);
    expect(missing.doc).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(h.site.writes()).toEqual([]);
  });

  it("reply --dry-run shows exactly what would be sent and sends nothing; --confirm publishes exactly that", async () => {
    const { reply } = await withNews();
    await h.cli("inbox", [...G, "--json"]);
    const text = "Opino que conviene comparar comisiones.";
    const args = ["--item", `comment:${reply.id}`, "--text", text, "--mention-author", ...G, "--json"];

    const dry = await h.cli("reply", [...args, "--dry-run"]);
    expect(dry.code).toBe(0);
    const body = {
      post_type: "comment",
      group_id: h.site.groupId,
      root_id: post.id,
      parent_id: top.id,
      metadata: { content: `${mention(ana)} ${text}`, attachments: "", action: 0, video_ids: "" },
    };
    expect(dry.doc).toMatchObject({
      ok: true,
      dryRun: true,
      sent: false,
      target: { kind: "reply", postId: post.id, parentId: top.id, post: { title: "Duda con el broker" } },
      request: { method: "POST", url: "https://api2.skool.com/posts?follow=true", body },
      comment: null,
    });
    expect(dry.doc.confirm).toMatch(/^[a-f0-9]{12}$/);
    expect(h.site.writes()).toEqual([]);
    expect(JSON.stringify(dry.doc)).not.toContain("auth_token");

    // A different text does not pass with the old confirmation
    const changed = await h.cli("reply", ["--item", `comment:${reply.id}`, "--text", "Otra cosa", ...G, "--json", "--confirm", dry.doc.confirm]);
    expect(changed.code).toBe(1);
    expect(changed.doc).toMatchObject({ ok: false, sent: false, error: { code: "confirm_mismatch" } });
    expect(h.site.writes()).toEqual([]);

    const real = await h.cli("reply", [...args, "--confirm", dry.doc.confirm]);
    expect(real.code).toBe(0);
    expect(real.doc).toMatchObject({ ok: true, dryRun: false, sent: true, markedDone: `comment:${reply.id}` });
    expect(real.doc.comment.url).toContain(`/${GROUP}/${post.slug}?p=`);
    // Exactly one write, with exactly the previewed body
    expect(h.site.writes()).toHaveLength(1);
    expect(h.site.written).toEqual([{ path: "/posts?follow=true", body }]);
    const write = h.seen.find((r) => r.method === "POST");
    expect(write?.url).toBe("https://api2.skool.com/posts?follow=true");
    expect(write?.cookie).toMatch(/^auth_token=/);

    // The item is handled, and the owner's own new comment does not come back as news
    h.advance(15);
    const after = await h.cli("inbox", [...G, "--json"]);
    expect(after.doc.items.map((i: any) => i.type)).toEqual(["dm"]);

    // Sending the same again is refused
    h.advance(15);
    const twice = await h.cli("reply", ["--post", post.slug, "--to", top.id, "--text", `${mention(ana)} ${text}`, ...G, "--json"]);
    expect(twice.code).toBe(3);
    expect(twice.doc).toMatchObject({ sent: false, error: { code: "duplicate" } });
    expect(h.site.writes()).toHaveLength(1);
  });

  it("reply --post comments on a post; --to replies to a comment; text can come from a file", async () => {
    const file = join(h.dir, "respuesta.txt");
    writeFileSync(file, "Bienvenido al grupo.\nCualquier duda, aquí estamos.\n");
    const onPost = await h.cli("reply", ["--post", post.slug, "--file", file, ...G, "--json"]);
    expect(onPost.code).toBe(0);
    expect(h.site.written[0].body).toMatchObject({
      root_id: post.id,
      parent_id: post.id,
      metadata: { content: "Bienvenido al grupo.\nCualquier duda, aquí estamos." },
    });

    h.advance(5);
    const onComment = await h.cli("reply", ["--post", post.slug, "--to", top.id.slice(0, 8), "--text", "Gracias por contarlo", ...G, "--json"]);
    expect(onComment.code).toBe(0);
    expect(h.site.written[1].body).toMatchObject({ root_id: post.id, parent_id: top.id });
    expect(onComment.doc.markedDone).toBeNull();
  });

  it("reply refuses a bad call before touching Skool, and reports a refusal from Skool", async () => {
    const code = async (args: string[]) => {
      const r = await h.cli("reply", [...args, ...G, "--json"]);
      return [r.code, r.doc.error?.code];
    };
    expect(await code(["--text", "Hola"])).toEqual([1, "bad_target"]);
    expect(await code(["--post", post.slug, "--item", "comment:x", "--text", "Hola"])).toEqual([1, "bad_target"]);
    expect(await code(["--post", post.slug])).toEqual([1, "empty_text"]);
    expect(await code(["--item", "comment:nada", "--text", "Hola"])).toEqual([1, "item_not_found"]);
    expect(h.seen).toEqual([]);
    expect(await code(["--post", post.slug, "--to", "f".repeat(32), "--text", "Hola"])).toEqual([1, "target_not_found"]);

    h.site.writeMode = "expired";
    expect(await code(["--post", post.slug, "--text", "Hola"])).toEqual([3, "session_expired"]);
    expect(h.site.written).toEqual([]);
    // A refusal is not remembered as a send: the same text goes through once the session is back
    h.site.writeMode = "ok";
    h.advance(5);
    expect(await code(["--post", post.slug, "--text", "Hola"])).toEqual([0, undefined]);
  });

  it("inbox-doctor prints counts and field names only: no name, text or id of anybody", async () => {
    h.site.addComment(post, ana, `Texto privado de ${mention(beto)}`, at(-300), top);
    h.site.addNotification("mention-comment", h.site.commentLink(post, top), at(-200));
    h.site.addNotification("upvote-post", `/${GROUP}/${post.slug}`, at(-100));
    h.site.addMessage(beto, beto, "Mensaje privado que no debe verse", at(-50));

    const run = await h.cli("inbox-doctor", [...G, "--json", "--shape", "--messages"]);
    expect(run.code).toBe(0);
    expect(run.doc.ok).toBe(true);
    const check = (name: string) => run.doc.checks.find((c: any) => c.name === name);
    expect(check("feed").facts).toMatchObject({ posts: 1, groupIdOnPage: true, withCommentCount: 1, withLastCommentTime: 1 });
    expect(check("conversation").facts).toMatchObject({ declaredComments: 2, readComments: 2, complete: true, via: "page", replies: 1 });
    expect(check("notifications").facts).toMatchObject({ count: 2, "action:mention-comment": 1, "action:upvote-post": 1 });
    expect(check("messages").facts).toMatchObject({ conversations: 1, messagesInLatest: 1 });

    const human = await h.cli("inbox-doctor", [...G, "--shape", "--messages"]);
    for (const output of [run.out, human.out]) {
      for (const p of [owner, ana, beto]) {
        expect(output).not.toContain(p.firstName);
        expect(output).not.toContain(p.handle);
        expect(output).not.toContain(p.id);
      }
      for (const secret of ["Duda con el broker", "Cuál usan", "uno de prueba", "Texto privado", "Mensaje privado", post.slug, "auth_token"]) {
        expect(output).not.toContain(secret);
      }
    }
    expect(h.seen.every((r) => r.method === "GET")).toBe(true);

    h.site.mode = "redesigned";
    const broken = await h.cli("inbox-doctor", [...G, "--json"]);
    expect(broken.code).toBe(2);
    expect(broken.doc.checks.find((c: any) => c.name === "feed").problem.kind).toBe("structure_changed");
  });
});
