import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mention, person, type FakeComment, type FakePost } from "./helpers/fake-community.js";
import { startHarness, type Harness } from "./helpers/community-harness.js";

const GROUP = "grupo-de-prueba";

/** Tool names that change something on Skool, by what they are called */
const WRITES = /(^skool_login$|_create_|_edit_|_delete_|_move_|_duplicate_|_send_|_mark_|^skool_reply$)/;

describe("skool-mcp-server tools", () => {
  let h: Harness;
  let post: FakePost;
  let top: FakeComment;
  const ana = person(2);
  const beto = person(3);
  const at = (minutes: number) => new Date(h.now() + minutes * 60_000).toISOString();

  async function connect(options: { readOnly?: boolean; allowReply?: boolean }) {
    const { buildServer } = await import("../src/mcp/tools.js");
    const built = buildServer(options);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "prueba", version: "0.0.0" });
    await Promise.all([built.server.connect(serverSide), client.connect(clientSide)]);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      const text = res.content[0]?.text ?? "";
      let doc: any = null;
      try {
        doc = JSON.parse(text);
      } catch {
        // an error message, not JSON
      }
      return { isError: Boolean(res.isError), text, doc };
    };
    return { built, listed, call };
  }

  beforeEach(() => {
    h = startHarness();
    post = h.site.addPost(ana, "Duda con el broker", "¿Cuál usan?", at(-600));
    top = h.site.addComment(post, beto, "Yo uso uno de prueba", at(-500));
  });

  afterEach(() => h.teardown());

  it("in read-only mode the writing tools do not exist", async () => {
    const full = await connect({});
    const readOnly = await connect({ readOnly: true });
    const { READ_ONLY_TOOLS } = await import("../src/mcp/tools.js");

    expect(full.built.mode).toBe("full");
    expect(readOnly.built.mode).toBe("read-only");
    expect(new Set(readOnly.listed)).toEqual(new Set(READ_ONLY_TOOLS));
    expect(readOnly.listed).toEqual(readOnly.built.tools);
    for (const name of ["skool_inbox", "skool_inbox_done", "skool_thread", "skool_reply_preview"]) {
      expect(readOnly.listed).toContain(name);
    }
    // Nothing that writes got through, by list and by name
    const writing = full.listed.filter((name) => WRITES.test(name));
    expect(writing.length).toBeGreaterThan(15);
    expect(writing).toContain("skool_reply");
    expect(writing).toContain("skool_delete_post");
    expect(writing).toContain("skool_send_chat_message");
    for (const name of writing) expect(readOnly.listed).not.toContain(name);
    for (const name of readOnly.listed) expect(WRITES.test(name)).toBe(false);
    // Every tool of the full server is either on the read list or recognisably a writing tool
    for (const name of full.listed) expect(READ_ONLY_TOOLS.has(name) || WRITES.test(name)).toBe(true);

    // Calling one anyway is an error, and nothing reaches Skool
    const attempt = await readOnly.call("skool_reply", { group: GROUP, post: post.slug, text: "Hola", confirm: "000000000000" });
    expect(attempt.isError).toBe(true);
    const other = await readOnly.call("skool_delete_post", { group: GROUP, post_id: post.id });
    expect(other.isError).toBe(true);
    expect(h.seen).toEqual([]);
  });

  it("--allow-reply adds the reply tool and nothing else that writes", async () => {
    const readOnly = await connect({ readOnly: true });
    const withReply = await connect({ readOnly: true, allowReply: true });
    expect(withReply.built.mode).toBe("read-only+reply");
    expect(withReply.listed.filter((n) => !readOnly.listed.includes(n))).toEqual(["skool_reply"]);
  });

  it("read-only: inbox, conversation, preview and done work, and only read from Skool", async () => {
    const mcp = await connect({ readOnly: true });
    expect((await mcp.call("skool_inbox", { group: GROUP })).doc).toMatchObject({ status: "ok", firstRun: true, items: [] });
    h.advance(15);
    const reply = h.site.addComment(post, ana, "¿Y las comisiones?", at(-5), top);

    const inbox = await mcp.call("skool_inbox", { group: GROUP });
    expect(inbox.doc).toMatchObject({ schemaVersion: 1, status: "ok", counts: { new: 1, waiting: 1 } });
    const item = inbox.doc.items[0];
    expect(item).toMatchObject({ id: `comment:${reply.id}`, type: "reply", text: "¿Y las comisiones?" });

    const thread = await mcp.call("skool_thread", { group: GROUP, post: item.context.post.url });
    expect(thread.doc).toMatchObject({ ok: true, complete: true, readComments: 2 });

    const preview = await mcp.call("skool_reply_preview", { group: GROUP, item: item.id, text: "Depende del broker.", mention_author: true });
    expect(preview.doc).toMatchObject({
      ok: true,
      dryRun: true,
      sent: false,
      request: { body: { root_id: post.id, parent_id: top.id, metadata: { content: `${mention(ana)} Depende del broker.` } } },
    });
    expect(preview.doc.confirm).toMatch(/^[a-f0-9]{12}$/);

    const peek = await mcp.call("skool_inbox", { group: GROUP, fetch: false });
    expect(peek.doc).toMatchObject({ status: "not_fetched", counts: { waiting: 1 } });
    const done = await mcp.call("skool_inbox_done", { group: GROUP, ids: [item.id] });
    expect(done.doc).toMatchObject({ ok: true, marked: [item.id], waiting: 0 });

    expect(h.seen.length).toBeGreaterThan(0);
    expect(h.seen.every((r) => r.method === "GET")).toBe(true);
    expect(h.site.written).toEqual([]);
  });

  it("an error comes back as a code to report, not as an empty inbox", async () => {
    const mcp = await connect({ readOnly: true });
    h.site.mode = "logged_out";
    h.site.sessionValid = "expired";
    const inbox = await mcp.call("skool_inbox", { group: GROUP });
    expect(inbox.doc).toMatchObject({ status: "failed", error: { code: "session_expired" } });
    const thread = await mcp.call("skool_thread", { group: GROUP, post: post.slug });
    expect(thread.doc).toMatchObject({ ok: false, error: { code: "session_expired" } });
  });

  it("skool_check_session tells an active session from an account that can see the group", async () => {
    const mcp = await connect({ readOnly: true });
    const ok = await mcp.call("skool_check_session", { group: GROUP });
    expect(ok.text).toBe(`OK: Session is active, and this account can see the group "${GROUP}".`);

    // The session of another account: active, and blind to this group
    h.site.mode = "not_a_member";
    const wrong = await mcp.call("skool_check_session", { group: GROUP });
    expect(wrong.text).toContain("FAIL: Session is active, but this account cannot see the group");
    expect(wrong.text).toContain("skool login --force");

    h.site.sessionValid = "expired";
    expect((await mcp.call("skool_check_session", { group: GROUP })).text).toBe("FAIL: Session expired. Run: skool login");
    expect(h.seen.every((r) => r.method === "GET")).toBe(true);
  });

  it("with reply allowed: publishes only what was previewed", async () => {
    const mcp = await connect({ readOnly: true, allowReply: true });
    const args = { group: GROUP, post: post.slug, to: top.id, text: "Gracias por compartirlo." };
    const preview = await mcp.call("skool_reply_preview", args);
    expect(h.site.written).toEqual([]);

    const noConfirm = await mcp.call("skool_reply", args);
    expect(noConfirm.isError).toBe(true);
    const edited = await mcp.call("skool_reply", { ...args, text: "Gracias por compartirlo!!", confirm: preview.doc.confirm });
    expect(edited.doc).toMatchObject({ sent: false, error: { code: "confirm_mismatch" } });
    expect(h.site.written).toEqual([]);

    const sent = await mcp.call("skool_reply", { ...args, confirm: preview.doc.confirm });
    expect(sent.doc).toMatchObject({ ok: true, sent: true });
    expect(h.site.written).toHaveLength(1);
    expect(h.site.written[0].body).toEqual(preview.doc.request.body);
  });
});
