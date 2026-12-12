import { describe, it, expect, beforeEach } from "vitest";
import { Pacer } from "../src/core/pacer.js";
import { findPostById, pacedTransport, readFeedPage, readThread } from "../src/core/thread-reader.js";
import { FakeCommunity, fullName, person, type FakePost } from "./helpers/fake-community.js";

const GROUP = "grupo-de-prueba";

describe("reading a whole conversation", () => {
  let site: FakeCommunity;
  let post: FakePost;
  const open = (budget = 40) =>
    pacedTransport({ fetchPage: site.fetchPage, apiGet: site.apiGet, checkSession: site.checkSession }, new Pacer({ minGapMs: 0, budget }));

  beforeEach(() => {
    site = new FakeCommunity();
    post = site.addPost(person(2), "Dudas de instalación", "¿Alguien me ayuda?", "2026-12-14T09:00:00.000Z");
  });

  it("takes a short conversation from the post page alone, in one request", async () => {
    const [a] = site.addComments(post, 3, "2026-12-14T09:10:00.000Z");
    site.addComment(post, person(4), "Respuesta al primero", "2026-12-14T09:30:00.000Z", a);
    const read = await readThread(open(), GROUP, post.slug);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read).toMatchObject({ complete: true, declaredComments: 4, via: ["page"], problem: null, groupId: site.groupId });
    expect(read.thread.post).toMatchObject({ title: "Dudas de instalación", author: { name: fullName(person(2)) } });
    expect(read.thread.comments).toHaveLength(4);
    expect(read.thread.comments[1]).toMatchObject({ depth: 2, text: "Respuesta al primero" });
    expect(site.requests).toHaveLength(1);
  });

  it("asks the API for the rest of a long conversation, and returns every comment in order", async () => {
    const all = site.addComments(post, 70, "2026-12-14T09:10:00.000Z");
    site.addComment(post, person(4), "Una respuesta", "2026-12-14T12:00:00.000Z", all[40]);
    const read = await readThread(open(), GROUP, post.slug);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.complete).toBe(true);
    expect(read.via).toEqual(["page", "api"]);
    expect(read.thread.comments).toHaveLength(71);
    const tops = read.thread.comments.filter((c) => c.depth === 1).map((c) => c.id);
    expect(tops).toEqual(all.map((c) => c.id));
    expect(read.thread.comments[41]).toMatchObject({ depth: 2, topLevelId: all[40].id });
    expect(site.maxConcurrent).toBe(1);
    expect(site.writes()).toEqual([]);
  });

  it("fills in names when the API only sends who wrote each comment by id", async () => {
    site.apiUsers = false;
    site.addComments(post, 30, "2026-12-14T09:10:00.000Z", person(3));
    const read = await readThread(open(), GROUP, post.slug);
    expect(read.ok && read.complete).toBe(true);
    if (!read.ok) return;
    expect(read.thread.comments.every((c) => c.author.id === person(3).id && c.author.name === fullName(person(3)))).toBe(true);
  });

  it("says the read is partial, and why, when the rest cannot be fetched", async () => {
    site.addComments(post, 30, "2026-12-14T09:10:00.000Z");
    site.apiMode = "http_500";
    const read = await readThread(open(), GROUP, post.slug);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.complete).toBe(false);
    expect(read.thread.comments).toHaveLength(10);
    expect(read.problem).toMatchObject({ kind: "partial" });
    expect(read.problem?.detail).toContain("Read 10 of 30");
    expect(read.problem?.detail).toContain("http_error");
  });

  it("is partial, not complete, when Skool does not say how many comments there are", async () => {
    site.countField = null;
    site.groupId = null;
    site.addComments(post, 3, "2026-12-14T09:10:00.000Z");
    const read = await readThread(open(), GROUP, post.slug);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.complete).toBe(false);
    expect(read.problem?.detail).toContain("does not say how many");
  });

  it("stops at the request budget and says so", async () => {
    site.addComments(post, 70, "2026-12-14T09:10:00.000Z");
    const read = await readThread(open(2), GROUP, post.slug);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.complete).toBe(false);
    expect(read.problem?.detail).toContain("budget_exhausted");
    expect(site.requests).toHaveLength(2);
  });

  it("names each failure instead of returning an empty conversation", async () => {
    const kind = async () => {
      const read = await readThread(open(), GROUP, post.slug);
      return read.ok ? "ok" : read.problem.kind;
    };
    site.mode = "logged_out";
    site.sessionValid = "expired";
    expect(await kind()).toBe("session_expired");
    site.sessionValid = "valid";
    expect(await kind()).toBe("no_access");
    site.mode = "firewall";
    expect(await kind()).toBe("blocked");
    site.mode = "offline";
    expect(await kind()).toBe("network");
    site.mode = "redesigned";
    expect(await kind()).toBe("structure_changed");
    site.mode = "http_500";
    expect(await kind()).toBe("http_error");
    site.mode = "ok";
    const missing = await readThread(open(), GROUP, "no-existe");
    expect(missing.ok ? "ok" : missing.problem.kind).toBe("not_found");
  });

  it("reads the feed page by page and finds a post by its id", async () => {
    for (let i = 0; i < 7; i++) site.addPost(person(3), `Otro tema ${i}`, "texto", `2026-12-14T10:0${i}:00.000Z`);
    const first = await readFeedPage(open(), GROUP);
    expect(first.ok && first.posts).toHaveLength(5);
    const found = await findPostById(open(), GROUP, post.id);
    expect(found.ok && found.post.slug).toBe(post.slug);
    const none = await findPostById(open(), GROUP, "f".repeat(32));
    expect(none.ok ? "ok" : none.problem.kind).toBe("not_found");
  });
});
