import { describe, it, expect, beforeEach } from "vitest";
import { readMembers, readPending } from "../src/core/group-reader.js";
import { FakeSkool, makePendingUser } from "./helpers/fake-skool.js";

const GROUP = "grupo-de-prueba";
const fast = { pageDelayMs: 0 };

describe("readMembers", () => {
  let skool: FakeSkool;
  beforeEach(() => {
    skool = new FakeSkool();
  });

  it("reads a small group completely", async () => {
    skool.addMembers(3);
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read).toMatchObject({ ok: true, complete: true, problem: null, declaredTotal: 3, groupName: "Grupo de Prueba" });
    expect(read.items).toHaveLength(3);
  });

  it("walks every page, not just the first", async () => {
    skool.addMembers(75);
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read.complete).toBe(true);
    expect(read.items).toHaveLength(75);
    expect(read.pagesRead).toBe(4); // 3 pages of people + the empty page that proves the end
    expect(new Set(read.items.map((m) => m.id)).size).toBe(75);
  });

  it("is complete without a declared total when an empty page ends the list", async () => {
    skool.totalField = null;
    skool.addMembers(31);
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read).toMatchObject({ ok: true, complete: true, declaredTotal: null });
    expect(read.items).toHaveLength(31);
  });

  it("accepts a repeated or 404 page as the end only when the total vouches for the count", async () => {
    skool.addMembers(40);
    skool.pastEnd = "repeat";
    expect((await readMembers(skool.fetchPage, GROUP, fast)).complete).toBe(true);
    skool.pastEnd = "404";
    expect((await readMembers(skool.fetchPage, GROUP, fast)).complete).toBe(true);
  });

  it("is NOT complete when the end of the list cannot be proven", async () => {
    skool.addMembers(40);
    skool.totalField = null;
    skool.pastEnd = "repeat";
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read.ok).toBe(true);
    expect(read.complete).toBe(false);
    expect(read.problem?.kind).toBe("pagination");
    expect(read.items).toHaveLength(40);
  });

  it("is NOT complete when fewer members were read than Skool reports", async () => {
    skool.addMembers(10);
    skool.totalOffset = 5;
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read).toMatchObject({ ok: true, complete: false });
    expect(read.problem).toEqual({ kind: "count_mismatch", detail: "Read 10 but Skool reports 15" });
  });

  it("keeps what it read but is NOT complete when a later page fails", async () => {
    skool.addMembers(70);
    skool.failOnPage = 2;
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read.ok).toBe(true);
    expect(read.complete).toBe(false);
    expect(read.items).toHaveLength(30);
    expect(read.problem?.kind).toBe("http_error");
  });

  it("reports an expired session instead of an empty group", async () => {
    skool.addMembers(5);
    skool.mode = "logged_out";
    skool.sessionValid = "expired";
    const read = await readMembers(skool.fetchPage, GROUP, { ...fast, checkSession: skool.checkSession });
    expect(read).toMatchObject({ ok: false, complete: false, items: [] });
    expect(read.problem?.kind).toBe("session_expired");
  });

  it("assumes an expired session when Skool shows the About page and the session cannot be checked", async () => {
    skool.mode = "logged_out";
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read.problem?.kind).toBe("session_expired");
  });

  it("reports no access when the session is fine but Skool shows the About page", async () => {
    skool.mode = "logged_out";
    skool.sessionValid = "valid";
    const read = await readMembers(skool.fetchPage, GROUP, { ...fast, checkSession: skool.checkSession });
    expect(read.problem?.kind).toBe("no_access");
  });

  it("reports a redesigned page as a structure change, not as zero members", async () => {
    skool.addMembers(5);
    skool.mode = "redesigned";
    const read = await readMembers(skool.fetchPage, GROUP, { ...fast, checkSession: skool.checkSession });
    expect(read.ok).toBe(false);
    expect(read.problem?.kind).toBe("structure_changed");
  });

  it.each([
    ["firewall", "blocked"],
    ["offline", "network"],
    ["http_500", "http_error"],
    ["no_payload", "structure_changed"],
  ] as const)("classifies %s as %s", async (mode, kind) => {
    skool.addMembers(3);
    skool.mode = mode;
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read.ok).toBe(false);
    expect(read.problem?.kind).toBe(kind);
  });

  it("treats an empty member list as a bad read (a group always has its owner)", async () => {
    const read = await readMembers(skool.fetchPage, GROUP, fast);
    expect(read).toMatchObject({ ok: false, complete: false });
    expect(read.problem?.kind).toBe("suspicious");
  });

  it("reads the tier only through the configured field", async () => {
    skool.addMembers(2, 1, { tier: "Premium" });
    skool.addMembers(1, 3);
    const plain = await readMembers(skool.fetchPage, GROUP, fast);
    expect(plain.items.every((m) => m.tier === null)).toBe(true);
    const withTier = await readMembers(skool.fetchPage, GROUP, {
      ...fast,
      tier: { field: "member.metadata.tierName", whenMissing: "standard" },
    });
    expect(withTier.items.map((m) => m.tier).sort()).toEqual(["premium", "premium", "standard"]);
  });

  it("only issues GET-style page reads under the group's members path", async () => {
    skool.addMembers(35);
    await readMembers(skool.fetchPage, GROUP, fast);
    expect(skool.requests.every((u) => u.startsWith(`https://www.skool.com/${GROUP}/-/members`))).toBe(true);
  });
});

describe("readPending", () => {
  let skool: FakeSkool;
  let activeIds: Set<string>;
  beforeEach(async () => {
    skool = new FakeSkool();
    skool.addMembers(4);
    activeIds = new Set((await readMembers(skool.fetchPage, GROUP, fast)).items.map((m) => m.id));
  });

  it("reads requests from the tab that really returns them", async () => {
    skool.pending = [makePendingUser(101, [{ question: "¿Correo?", answer: "persona@ejemplo.test" }]), makePendingUser(102)];
    const read = await readPending(skool.fetchPage, GROUP, activeIds, fast);
    expect(read).toMatchObject({ ok: true, complete: true, variant: "tab", problem: null });
    expect(read.items.map((p) => p.id)).toEqual([makePendingUser(101).id, makePendingUser(102).id]);
    expect(read.items[0].answers).toHaveLength(1);
  });

  it("skips a URL variant that Skool ignores and finds the one that works", async () => {
    skool.pendingParam = "t";
    skool.pending = [makePendingUser(101)];
    const read = await readPending(skool.fetchPage, GROUP, activeIds, fast);
    expect(read.variant).toBe("t");
    expect(read.items).toHaveLength(1);
    expect(read.tried).toEqual([
      { variant: "tab", outcome: "ignored" },
      { variant: "t", outcome: "accepted:1" },
    ]);
  });

  it("tries the variant that worked last time first", async () => {
    skool.pendingParam = "t";
    const read = await readPending(skool.fetchPage, GROUP, activeIds, { ...fast, preferredVariant: "t" });
    expect(read.tried).toEqual([{ variant: "t", outcome: "accepted:0" }]);
  });

  it("never reports current members as pending requests when no variant works", async () => {
    skool.pendingParam = null;
    const read = await readPending(skool.fetchPage, GROUP, activeIds, fast);
    expect(read).toMatchObject({ ok: false, items: [], variant: null });
    expect(read.problem?.kind).toBe("pending_unavailable");
  });

  it("an empty request list is a valid, complete read", async () => {
    const read = await readPending(skool.fetchPage, GROUP, activeIds, fast);
    expect(read).toMatchObject({ ok: true, complete: true, items: [] });
  });

  it("drops somebody approved between the two reads", async () => {
    const approved = skool.addMembers(1, 300)[0];
    skool.pending = [makePendingUser(300), makePendingUser(301)];
    const ids = new Set([...activeIds, String(approved.id)]);
    const read = await readPending(skool.fetchPage, GROUP, ids, fast);
    expect(read.items.map((p) => p.id)).toEqual([makePendingUser(301).id]);
  });

  it("stops at once on session trouble", async () => {
    skool.mode = "offline";
    const read = await readPending(skool.fetchPage, GROUP, activeIds, fast);
    expect(read.ok).toBe(false);
    expect(read.problem?.kind).toBe("network");
    expect(read.tried).toHaveLength(1);
  });
});
