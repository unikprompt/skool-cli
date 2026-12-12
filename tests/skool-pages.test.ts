import { describe, it, expect } from "vitest";
import {
  extractTier,
  getPath,
  parseMembersPage,
  probeUsers,
  probeValues,
  tierCandidates,
  toWatchedMember,
  toWatchedPending,
} from "../src/core/skool-pages.js";
import { makePendingUser, makeUser } from "./helpers/fake-skool.js";

const membersPayload = (users: unknown[], extra: Record<string, unknown> = {}) => ({
  page: "/[group]/-/members",
  props: { pageProps: { users, currentGroup: { metadata: { displayName: "Grupo de Prueba" } }, ...extra } },
});

describe("parseMembersPage", () => {
  it("recognises a members page and reads the declared total and group name", () => {
    const parsed = parseMembersPage(membersPayload([makeUser(1), makeUser(2)], { totalUsers: 2 }));
    expect(parsed.kind).toBe("members");
    if (parsed.kind !== "members") return;
    expect(parsed.users).toHaveLength(2);
    expect(parsed.declaredTotal).toBe(2);
    expect(parsed.declaredTotalField).toBe("totalUsers");
    expect(parsed.groupName).toBe("Grupo de Prueba");
  });

  it("reports no total when the page declares none", () => {
    const parsed = parseMembersPage(membersPayload([makeUser(1)]));
    expect(parsed.kind === "members" && parsed.declaredTotal).toBe(null);
  });

  it("does not mistake the About page of a logged-out visitor for an empty member list", () => {
    const parsed = parseMembersPage({ page: "/[group]/about", props: { pageProps: { currentGroup: {} } } });
    expect(parsed).toEqual({ kind: "not_members", route: "/[group]/about", looksLike: "about" });
  });

  it("flags a members route without a user list as something else", () => {
    const parsed = parseMembersPage({ page: "/[group]/-/members", props: { pageProps: { rows: [] } } });
    expect(parsed).toMatchObject({ kind: "not_members", looksLike: "other" });
  });

  it("survives garbage", () => {
    expect(parseMembersPage(null).kind).toBe("not_members");
    expect(parseMembersPage("nope").kind).toBe("not_members");
    expect(parseMembersPage({ props: { pageProps: { users: "x" } } }).kind).toBe("not_members");
  });
});

describe("toWatchedMember", () => {
  it("maps the basics", () => {
    const m = toWatchedMember(makeUser(3, { role: "admin", joinedAt: "2026-12-01T08:00:00Z" }));
    expect(m).toMatchObject({
      id: "00000000000000000000000000000003",
      firstName: "Tomás",
      name: "Tomás Duarte 3",
      role: "admin",
      tier: null,
      joinedAt: "2026-12-01T08:00:00.000Z",
    });
  });

  it("returns null without an id and null join date when absent", () => {
    expect(toWatchedMember({ name: "x" })).toBeNull();
    expect(toWatchedMember({ id: "a", name: "sin-fecha" })?.joinedAt).toBeNull();
  });

  it("falls back to the handle when there is no name", () => {
    expect(toWatchedMember({ id: "a", name: "solo-usuario" })?.name).toBe("solo-usuario");
  });
});

describe("extractTier", () => {
  const user = makeUser(1, { tier: "Premium" });

  it("is null unless a tier field is configured: never guessed", () => {
    expect(extractTier(user)).toBeNull();
    expect(extractTier(user, null)).toBeNull();
    expect(toWatchedMember(user)?.tier).toBeNull();
  });

  it("reads and normalises the configured field", () => {
    expect(extractTier(user, { field: "member.metadata.tierName" })).toBe("premium");
  });

  it("applies the value map (e.g. price or product id to tier name)", () => {
    const paid = { id: "a", member: { metadata: { priceCents: 7900 } } };
    expect(extractTier(paid, { field: "member.metadata.priceCents", map: { "7900": "vip", "3900": "premium" } })).toBe("vip");
  });

  it("uses whenMissing only when configured", () => {
    const free = makeUser(2);
    expect(extractTier(free, { field: "member.metadata.tierName" })).toBeNull();
    expect(extractTier(free, { field: "member.metadata.tierName", whenMissing: "standard" })).toBe("standard");
  });

  it("reads through JSON-encoded strings", () => {
    const u = { id: "a", member: { metadata: '{"plan":{"name":"VIP"}}' } };
    expect(getPath(u, "member.metadata.plan.name")).toBe("VIP");
    expect(extractTier(u, { field: "member.metadata.plan.name" })).toBe("vip");
  });
});

describe("toWatchedPending", () => {
  it("reads answers stored as a JSON survey string", () => {
    const p = toWatchedPending(
      makePendingUser(7, [{ question: "¿Por qué quieres entrar?", answer: "Para aprender" }])
    );
    expect(p?.requestedAt).toBe("2026-12-12T09:00:00.000Z");
    expect(p?.answers).toEqual([{ question: "¿Por qué quieres entrar?", answer: "Para aprender" }]);
  });

  it("reads answers stored as a plain array", () => {
    const p = toWatchedPending({
      id: "a",
      name: "x",
      member: { metadata: { answers: [{ question: "Q", answer: "A" }] } },
    });
    expect(p?.answers).toEqual([{ question: "Q", answer: "A" }]);
  });

  it("has no answers when there are none", () => {
    expect(toWatchedPending(makePendingUser(8))?.answers).toEqual([]);
  });
});

describe("probeUsers", () => {
  const users = [makeUser(1, { tier: "Premium" }), makeUser(2, { tier: "VIP" }), makeUser(3)];

  it("lists field paths with counts and shapes", () => {
    const fields = probeUsers(users);
    const tier = fields.find((f) => f.path === "member.metadata.tierName");
    expect(tier).toEqual({ path: "member.metadata.tierName", present: 2, distinct: 2, shapes: ["short-text"] });
    expect(fields.find((f) => f.path === "member.createdAt")?.shapes).toEqual(["iso-date"]);
    expect(fields.find((f) => f.path === "id")?.shapes).toEqual(["id-hex32"]);
  });

  it("looks inside JSON-encoded strings", () => {
    expect(probeUsers(users).some((f) => f.path === "metadata.spData(json).lv")).toBe(true);
  });

  it("never includes a value: no names, bios or ids in the output", () => {
    const dump = JSON.stringify(probeUsers(users));
    for (const u of users) {
      expect(dump).not.toContain(String(u.firstName));
      expect(dump).not.toContain(String(u.id));
    }
    expect(dump).not.toContain("Persona inventada");
    expect(dump).not.toContain("Premium");
  });

  it("suggests tier candidates by field name", () => {
    expect(tierCandidates(probeUsers(users)).map((f) => f.path)).toContain("member.metadata.tierName");
  });

  it("probeValues counts distinct values of one chosen path", () => {
    expect(probeValues(users, "member.metadata.tierName")).toEqual(
      expect.arrayContaining([
        { value: "Premium", count: 1 },
        { value: "VIP", count: 1 },
        { value: "(absent)", count: 1 },
      ])
    );
  });
});
