import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInbox } from "../src/core/inbox-runner.js";
import { sentLogPath } from "../src/core/inbox-state.js";
import { Pacer } from "../src/core/pacer.js";
import {
  buildReplyRequest,
  checkReplyText,
  confirmToken,
  publishedUrl,
  resolveReply,
  sendReply,
  type ReplyTarget,
} from "../src/core/reply.js";
import { pacedTransport } from "../src/core/thread-reader.js";
import { FakeCommunity, fullName, mention, person, type FakeComment, type FakePost } from "./helpers/fake-community.js";

const GROUP = "grupo-de-prueba";
const BASE = Date.parse("2026-12-14T15:00:00.000Z");
const T = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();

describe("answering", () => {
  let dir: string;
  let site: FakeCommunity;
  let post: FakePost;
  let top: FakeComment;
  let nested: FakeComment;
  let clock: number;
  let sleeps: number[];
  const saved = process.env.SKOOL_CLI_DATA_DIR;
  const owner = person(1);
  const ana = person(2);
  const beto = person(3);

  const open = () =>
    pacedTransport({ fetchPage: site.fetchPage, apiGet: site.apiGet, checkSession: site.checkSession }, new Pacer({ minGapMs: 0 }));
  const send = (target: ReplyTarget, text: string, options: { allowDuplicate?: boolean } = {}) =>
    sendReply(
      {
        apiPost: site.apiPost,
        now: () => new Date(clock),
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
      GROUP,
      target,
      text,
      options
    );
  const target = (): ReplyTarget => ({ groupId: site.groupId as string, postId: post.id, parentId: top.id });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-reply-"));
    process.env.SKOOL_CLI_DATA_DIR = dir;
    site = new FakeCommunity();
    clock = BASE;
    sleeps = [];
    post = site.addPost(ana, "Duda con el broker", "¿Cuál usan?", T(-600));
    top = site.addComment(post, beto, "Yo uso uno de prueba", T(-500));
    nested = site.addComment(post, ana, "¿Y qué tal las comisiones?", T(-400), top);
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.SKOOL_CLI_DATA_DIR;
    else process.env.SKOOL_CLI_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("builds exactly one request: a comment hanging from the post or from a comment", () => {
    const request = buildReplyRequest({ groupId: "g".repeat(32), postId: "p".repeat(32), parentId: "c".repeat(32) }, "Hola, gracias por escribir");
    expect(request).toEqual({
      method: "POST",
      url: "https://api2.skool.com/posts?follow=true",
      path: "/posts?follow=true",
      body: {
        post_type: "comment",
        group_id: "g".repeat(32),
        root_id: "p".repeat(32),
        parent_id: "c".repeat(32),
        metadata: { content: "Hola, gracias por escribir", attachments: "", action: 0, video_ids: "" },
      },
    });
    // The fingerprint follows the text and the place
    const other = buildReplyRequest({ groupId: "g".repeat(32), postId: "p".repeat(32), parentId: "c".repeat(32) }, "Hola, gracias por escribir.");
    expect(confirmToken(request)).toMatch(/^[a-f0-9]{12}$/);
    expect(confirmToken(request)).not.toBe(confirmToken(other));
  });

  it("refuses an empty or oversized text", () => {
    expect(checkReplyText("   \n")?.code).toBe("empty_text");
    expect(checkReplyText("x".repeat(10_001))?.code).toBe("too_long");
    expect(checkReplyText("Hola")).toBeNull();
  });

  describe("working out where the answer goes (reads only)", () => {
    it("comments on the post when no comment is named", async () => {
      const r = await resolveReply(open(), GROUP, { post: post.slug });
      expect(r.ok && r.resolved).toMatchObject({
        kind: "comment",
        target: { groupId: site.groupId, postId: post.id, parentId: post.id },
        post: { title: "Duda con el broker" },
        inReplyTo: null,
        itemId: null,
      });
    });

    it("replies under a comment, found by its id, by the start of its id or by its link", async () => {
      for (const spec of [
        { post: post.slug, to: top.id },
        { post: post.slug, to: top.id.slice(0, 8) },
        { post: `https://www.skool.com/${GROUP}/${post.slug}?p=${top.id.slice(0, 8)}` },
        { post: post.id, to: `comment:${top.id}` },
      ]) {
        const r = await resolveReply(open(), GROUP, spec);
        expect(r.ok && r.resolved).toMatchObject({
          kind: "reply",
          target: { postId: post.id, parentId: top.id },
          inReplyTo: { id: top.id, author: { name: fullName(beto) }, text: "Yo uso uno de prueba" },
          mention: null,
        });
      }
    });

    it("hangs the answer to a reply from the first-level comment, and offers the mention", async () => {
      const r = await resolveReply(open(), GROUP, { post: post.slug, to: nested.id });
      expect(r.ok && r.resolved).toMatchObject({
        kind: "reply",
        target: { parentId: top.id },
        inReplyTo: { id: nested.id },
        mention: mention(ana),
      });
    });

    it("says so when the comment, the post or the group is not the right one", async () => {
      const code = async (spec: Parameters<typeof resolveReply>[2]) => {
        const r = await resolveReply(open(), GROUP, spec);
        return r.ok ? "ok" : r.error.code;
      };
      expect(await code({ post: post.slug, to: "f".repeat(32) })).toBe("target_not_found");
      expect(await code({ post: post.slug, to: "abc" })).toBe("target_not_found");
      expect(await code({ post: "no-existe" })).toBe("not_found");
      expect(await code({ post: "https://www.skool.com/otro-grupo/algo" })).toBe("bad_target");
      expect(await code({})).toBe("bad_target");
      expect(await code({ item: "comment:nada" })).toBe("item_not_found");
      site.mode = "logged_out";
      site.sessionValid = "expired";
      expect(await code({ post: post.slug })).toBe("session_expired");
      expect(site.writes()).toEqual([]);
    });

    it("answers an inbox item without asking Skool anything", async () => {
      const inbox = (at: number) =>
        runInbox(
          { fetchPage: site.fetchPage, apiGet: site.apiGet, checkSession: site.checkSession, getSelfId: () => owner.id, now: () => new Date(BASE + at * 60_000), sleep: async () => {} },
          { group: GROUP, minGapMs: 0 }
        );
      await inbox(0);
      const fresh = site.addComment(post, ana, "¿Alguien más?", T(5), top);
      const dm = site.addMessage(beto, beto, "Te escribo por privado", T(6));
      await inbox(15);
      const before = site.requests.length;

      const r = await resolveReply(open(), GROUP, { item: `comment:${fresh.id}` });
      expect(r.ok && r.resolved).toMatchObject({
        kind: "reply",
        target: { groupId: site.groupId, postId: post.id, parentId: top.id },
        inReplyTo: { id: fresh.id, author: { name: fullName(ana) } },
        mention: mention(ana),
        itemId: `comment:${fresh.id}`,
      });
      const private_ = await resolveReply(open(), GROUP, { item: `dm:${dm}` });
      expect(private_.ok ? "ok" : private_.error.code).toBe("not_supported");
      expect(site.requests.length).toBe(before);
    });
  });

  describe("sending", () => {
    it("publishes one comment, exactly as built, and returns its link", async () => {
      const result = await send(target(), "Gracias por la pregunta");
      expect(result.ok).toBe(true);
      expect(site.written).toEqual([{ path: "/posts?follow=true", body: buildReplyRequest(target(), "Gracias por la pregunta").body }]);
      expect(top.replies.map((r) => [r.author.id, r.text])).toContainEqual([owner.id, "Gracias por la pregunta"]);
      if (!result.ok) return;
      expect(publishedUrl(GROUP, `https://www.skool.com/${GROUP}/${post.slug}`, result.commentId)).toBe(
        `https://www.skool.com/${GROUP}/${post.slug}?p=${result.commentId?.slice(0, 8)}`
      );
      expect(readFileSync(sentLogPath(GROUP), "utf-8")).not.toContain("Gracias por la pregunta");
    });

    it("refuses to publish the same text in the same place twice, unless told to", async () => {
      expect((await send(target(), "Gracias por la pregunta")).ok).toBe(true);
      clock += 60 * 60_000;
      const again = await send(target(), "  Gracias   por la pregunta ");
      expect(again.ok ? "ok" : again.error.code).toBe("duplicate");
      expect(site.written).toHaveLength(1);
      // Another place, or another text, is not a repeat
      expect((await send({ ...target(), parentId: post.id }, "Gracias por la pregunta")).ok).toBe(true);
      clock += 60 * 60_000;
      expect((await send(target(), "Gracias por la pregunta", { allowDuplicate: true })).ok).toBe(true);
      expect(site.written).toHaveLength(3);
    });

    it("does not know whether it was published when the connection dies, and will not blindly retry", async () => {
      site.writeMode = "offline";
      const lost = await send(target(), "Mensaje en el aire");
      expect(lost.ok ? "ok" : lost.error.code).toBe("unknown_outcome");
      expect(lost.ok ? "" : lost.error.hint).toContain("skool thread");
      site.writeMode = "ok";
      clock += 60 * 60_000;
      const retry = await send(target(), "Mensaje en el aire");
      expect(retry.ok ? "ok" : retry.error.code).toBe("duplicate");
      expect(retry.ok ? "" : retry.error.message).toContain("not known");
      expect(site.written).toHaveLength(1);
    });

    it("leaves no trace when Skool refuses, so the same text can be sent later", async () => {
      for (const [mode, code] of [
        ["refused", "no_access"],
        ["expired", "session_expired"],
        ["firewall", "blocked"],
      ] as const) {
        site.writeMode = mode;
        const refused = await send(target(), "Lo intento de nuevo");
        expect(refused.ok ? "ok" : refused.error.code).toBe(code);
        clock += 60 * 60_000;
      }
      expect(site.written).toEqual([]);
      site.writeMode = "ok";
      expect((await send(target(), "Lo intento de nuevo")).ok).toBe(true);
    });

    it("treats an unreadable answer as possibly published", async () => {
      site.writeMode = "garbage";
      const odd = await send(target(), "Respuesta rara");
      expect(odd.ok ? "ok" : odd.error.code).toBe("bad_response");
      site.writeMode = "ok";
      clock += 60 * 60_000;
      const retry = await send(target(), "Respuesta rara");
      expect(retry.ok ? "ok" : retry.error.code).toBe("duplicate");
    });

    it("publishes once when the same send is started twice at the same moment", async () => {
      const both = await Promise.all([send(target(), "Una sola vez"), send(target(), "Una sola vez")]);
      expect(both.map((r) => (r.ok ? "ok" : r.error.code)).sort()).toEqual(["locked", "ok"]);
      expect(site.written).toHaveLength(1);
    });

    it("never publishes two comments in quick succession", async () => {
      await send(target(), "Primero");
      clock += 5_000;
      await send(target(), "Segundo");
      expect(sleeps).toEqual([15_000]);
      clock += 60_000;
      await send(target(), "Tercero");
      expect(sleeps).toEqual([15_000]);
    });

    it("sends nothing when the text is empty, and writes no record", async () => {
      const empty = await send(target(), "  ");
      expect(empty.ok ? "ok" : empty.error.code).toBe("empty_text");
      expect(site.requests).toEqual([]);
      expect(existsSync(sentLogPath(GROUP))).toBe(false);
    });
  });
});
