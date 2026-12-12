import { describe, it, expect } from "vitest";
import {
  commentUrl,
  extractMentions,
  flattenComments,
  mentionSyntax,
  parseCommentsResponse,
  parseFeedPage,
  parsePostPage,
  parsePostRef,
  readableText,
  toIso,
} from "../src/core/skool-threads.js";
import { classifyApiResponse } from "../src/core/api-fetch.js";
import { selfIdFromAuthState } from "../src/core/page-fetch.js";
import { Pacer } from "../src/core/pacer.js";
import { FakeCommunity, fakeAuthState, fullName, mention, person } from "./helpers/fake-community.js";

const GROUP = "grupo-de-prueba";
const next = (html: string) => JSON.parse(html.split('type="application/json">')[1].split("</script>")[0]);

describe("times, mentions and links", () => {
  it("reads a time whether it comes as text, seconds, milliseconds or nanoseconds", () => {
    const iso = "2026-12-14T15:00:00.000Z";
    const ms = Date.parse(iso);
    expect(toIso(iso)).toBe(iso);
    expect(toIso(ms)).toBe(iso);
    expect(toIso(ms / 1000)).toBe(iso);
    expect(toIso(ms * 1000)).toBe(iso);
    expect(toIso(ms * 1e6)).toBe(iso);
    expect(toIso(String(ms))).toBe(iso);
    expect(toIso("")).toBeNull();
    expect(toIso("no es una fecha")).toBeNull();
    expect(toIso(undefined)).toBeNull();
  });

  it("finds mentions and shows the text as a person reads it", () => {
    const ana = person(2);
    const text = `Hola ${mention(ana)}, ¿lo viste? ${mention(ana)}`;
    expect(extractMentions(text)).toEqual([{ id: ana.id, name: fullName(ana) }]);
    expect(readableText(text)).toBe(`Hola @${fullName(ana)}, ¿lo viste? @${fullName(ana)}`);
    expect(mentionSyntax({ id: ana.id, name: fullName(ana) })).toBe(mention(ana));
  });

  it("understands a post given as link, slug or id", () => {
    expect(parsePostRef(`https://www.skool.com/${GROUP}/mi-post-3?p=51000004`)).toEqual({
      group: GROUP,
      slug: "mi-post-3",
      commentPrefix: "51000004",
    });
    expect(parsePostRef("mi-post-3")).toEqual({ slug: "mi-post-3" });
    expect(parsePostRef("a".repeat(32))).toEqual({ id: "a".repeat(32) });
    expect(parsePostRef("  ")).toEqual({});
    expect(commentUrl(GROUP, "mi-post-3", "51000004ffff")).toBe(`https://www.skool.com/${GROUP}/mi-post-3?p=51000004`);
  });
});

describe("pages and the comments API", () => {
  const site = new FakeCommunity();
  const post = site.addPost(person(2), "Primera duda", "¿Cómo se instala?", "2026-12-14T10:00:00.000Z");
  const c1 = site.addComment(post, person(3), "Yo tengo la misma duda", "2026-12-14T10:05:00.000Z");
  const c2 = site.addComment(post, person(4), "A mí me funcionó así", "2026-12-14T10:07:00.000Z");
  const r1 = site.addComment(post, person(2), "Gracias", "2026-12-14T10:09:00.000Z", c1);
  const r2 = site.addComment(post, person(3), "De nada", "2026-12-14T10:11:00.000Z", c1);

  it("reads the feed: posts with author, date, comment count and last comment", () => {
    const feed = parseFeedPage(next(site.respondPage(`https://www.skool.com/${GROUP}`).html), GROUP);
    expect(feed.kind).toBe("feed");
    if (feed.kind !== "feed") return;
    expect(feed.groupId).toBe(site.groupId);
    expect(feed.groupName).toBe("Grupo de Prueba");
    expect(feed.posts).toHaveLength(1);
    expect(feed.posts[0]).toMatchObject({
      id: post.id,
      slug: post.slug,
      title: "Primera duda",
      author: { id: person(2).id, name: fullName(person(2)), handle: person(2).handle },
      createdAt: "2026-12-14T10:00:00.000Z",
      commentCount: 4,
      lastCommentAt: "2026-12-14T10:11:00.000Z",
      pinned: false,
      url: `https://www.skool.com/${GROUP}/${post.slug}`,
    });
  });

  it("says when a page is not a feed, and what it looks like", () => {
    site.mode = "logged_out";
    const about = parseFeedPage(next(site.respondPage(`https://www.skool.com/${GROUP}`).html), GROUP);
    expect(about).toMatchObject({ kind: "not_feed", looksLike: "about" });
    site.mode = "redesigned";
    const other = parseFeedPage(next(site.respondPage(`https://www.skool.com/${GROUP}`).html), GROUP);
    expect(other).toMatchObject({ kind: "not_feed", looksLike: "other" });
    site.mode = "ok";
  });

  it("reads a post page: comments in order, each followed by its replies", () => {
    const page = parsePostPage(next(site.respondPage(`https://www.skool.com/${GROUP}/${post.slug}`).html), GROUP);
    expect(page.kind).toBe("post");
    if (page.kind !== "post") return;
    expect(page.comments.map((c) => [c.id, c.depth, c.parentId, c.topLevelId])).toEqual([
      [c1.id, 1, post.id, c1.id],
      [r1.id, 2, c1.id, c1.id],
      [r2.id, 2, c1.id, c1.id],
      [c2.id, 1, post.id, c2.id],
    ]);
    expect(page.comments[1]).toMatchObject({
      postId: post.id,
      author: { id: person(2).id, name: fullName(person(2)) },
      text: "Gracias",
      createdAt: "2026-12-14T10:09:00.000Z",
      url: `https://www.skool.com/${GROUP}/${post.slug}?p=${r1.id.slice(0, 8)}`,
    });
  });

  it("reads the API's comment tree, which spells its fields differently", () => {
    const res = classifyApiResponse(site.respondApi("GET", `/posts/${post.id}/comments?group-id=${site.groupId}&tail=true`));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const tree = parseCommentsResponse(res.data, { id: post.id, slug: post.slug }, GROUP);
    expect(tree?.comments.map((c) => c.id)).toEqual([c1.id, r1.id, r2.id, c2.id]);
    expect(tree?.comments[0]).toMatchObject({ author: { id: person(3).id, name: fullName(person(3)) }, createdAt: "2026-12-14T10:05:00.000Z" });
    expect(tree?.last).toBeTruthy();
    expect(parseCommentsResponse({ something: "else" }, post, GROUP)).toBeNull();
  });

  it("keeps anything nested deeper under its first-level comment", () => {
    const flat = flattenComments(
      [
        {
          post: { id: "c1", createdAt: "2026-12-14T10:00:00Z", metadata: { content: "uno" } },
          children: [
            {
              post: { id: "c2", parentId: "c1", createdAt: "2026-12-14T10:01:00Z", metadata: { content: "dos" } },
              children: [{ post: { id: "c3", parentId: "c2", createdAt: "2026-12-14T10:02:00Z", metadata: { content: "tres" } } }],
            },
          ],
        },
      ],
      { id: "p1", slug: "post" },
      GROUP
    );
    expect(flat.map((c) => [c.id, c.depth, c.parentId, c.topLevelId])).toEqual([
      ["c1", 1, "p1", "c1"],
      ["c2", 2, "c1", "c1"],
      ["c3", 2, "c2", "c1"],
    ]);
  });
});

describe("answers from the API, classified", () => {
  it("tells apart the ways a request fails", () => {
    const kind = (status: number, text = "{}", wafAction?: string) => {
      const r = classifyApiResponse({ status, text, wafAction });
      return r.ok ? "ok" : r.kind;
    };
    expect(kind(200, '{"a":1}')).toBe("ok");
    expect(kind(200, "")).toBe("ok");
    expect(kind(200, "<html>")).toBe("bad_response");
    expect(kind(401)).toBe("session_expired");
    expect(kind(403, '{"error":"forbidden"}')).toBe("no_access");
    expect(kind(403, "<html>Request blocked</html>")).toBe("blocked");
    expect(kind(202, "")).toBe("blocked");
    expect(kind(200, "{}", "challenge")).toBe("blocked");
    expect(kind(404)).toBe("not_found");
    expect(kind(429)).toBe("rate_limited");
    expect(kind(500, "boom")).toBe("http_error");
  });

  it("never reads a JSON answer as a firewall challenge, whatever its text says", () => {
    // A member's text may mention these words; a published comment must not look "blocked" and be sent again
    const published = JSON.stringify({ id: "abc", metadata: { content: "Carga challenge.js y captcha.js, gokuProps" } });
    expect(classifyApiResponse({ status: 200, text: published }).ok).toBe(true);
    expect(classifyApiResponse({ status: 202, text: published }).ok).toBe(true);
    const page = classifyApiResponse({ status: 200, text: "<html><script src=challenge.js></script></html>" });
    expect(page.ok ? "ok" : page.kind).toBe("blocked");
  });

  it("wraps a bare list so callers always get an object", () => {
    const r = classifyApiResponse({ status: 200, text: "[1,2]" });
    expect(r.ok && r.data).toEqual({ items: [1, 2] });
  });
});

describe("whose session it is", () => {
  it("reads only the account id from the session file", () => {
    const owner = person(1);
    expect(selfIdFromAuthState(fakeAuthState(owner))).toBe(owner.id);
    expect(selfIdFromAuthState({ cookies: [{ name: "auth_token", value: "no-es-un-token" }] })).toBeNull();
    expect(selfIdFromAuthState({ cookies: [] })).toBeNull();
    expect(selfIdFromAuthState(null)).toBeNull();
  });
});

describe("the pacer", () => {
  it("sends one request at a time, spaced, and stops at the budget", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const pacer = new Pacer({
      minGapMs: 1500,
      budget: 3,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    let running = 0;
    let most = 0;
    const starts: number[] = [];
    const job = () =>
      pacer.run(
        async () => {
          starts.push(clock);
          running += 1;
          most = Math.max(most, running);
          await new Promise((r) => setImmediate(r));
          running -= 1;
          return "done";
        },
        () => "no budget"
      );
    // Asked for all at once: they still go out one by one
    const results = await Promise.all([job(), job(), job(), job(), job()]);
    expect(results).toEqual(["done", "done", "done", "no budget", "no budget"]);
    expect(most).toBe(1);
    expect(starts).toEqual([0, 1500, 3000]);
    expect(sleeps).toEqual([1500, 1500]);
    expect(pacer.used).toBe(3);
    expect(pacer.remaining).toBe(0);
  });

  it("keeps going after a request throws", async () => {
    const pacer = new Pacer({ minGapMs: 0, budget: 5 });
    await expect(pacer.run(async () => Promise.reject(new Error("boom")), () => "x")).rejects.toThrow("boom");
    await expect(pacer.run(async () => "ok", () => "x")).resolves.toBe("ok");
  });
});
