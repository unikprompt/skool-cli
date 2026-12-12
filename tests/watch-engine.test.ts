import { describe, it, expect } from "vitest";
import { applyPass, buildSnapshot, type PassInput, type WatchEvent } from "../src/core/watch-engine.js";
import type { ListRead, PendingRead, ReadProblem } from "../src/core/group-reader.js";
import type { WatchedMember, WatchedPending } from "../src/core/skool-pages.js";
import { newWatchState, type WatchState } from "../src/core/watch-state.js";

const T0 = Date.parse("2026-12-14T12:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

function member(n: number, tier: string | null = null): WatchedMember {
  return {
    id: `m${n}`,
    handle: `persona-${n}`,
    firstName: "Persona",
    lastName: `Inventada ${n}`,
    name: `Persona Inventada ${n}`,
    role: "member",
    tier,
    joinedAt: "2026-12-01T00:00:00.000Z",
  };
}

function request(n: number): WatchedPending {
  return {
    id: `p${n}`,
    handle: `aspirante-${n}`,
    firstName: "Aspirante",
    lastName: String(n),
    name: `Aspirante ${n}`,
    requestedAt: "2026-12-14T11:00:00.000Z",
    answers: [],
  };
}

function membersRead(items: WatchedMember[], over: Partial<ListRead<WatchedMember>> = {}): ListRead<WatchedMember> {
  return { ok: true, complete: true, items, pagesRead: 1, declaredTotal: items.length, problem: null, groupName: null, ...over };
}

function failedRead(kind: ReadProblem["kind"]): ListRead<WatchedMember> {
  return { ok: false, complete: false, items: [], pagesRead: 0, declaredTotal: null, problem: { kind, detail: "x" }, groupName: null };
}

function pendingRead(items: WatchedPending[], over: Partial<PendingRead> = {}): PendingRead {
  return { ok: true, complete: true, items, pagesRead: 1, declaredTotal: null, problem: null, groupName: null, variant: "tab", ...over };
}

/** Drives several passes, keeping the state between them like the real watcher does */
class Sim {
  state: WatchState = newWatchState("grupo-de-prueba", at(0));
  minute = 0;

  pass(input: Partial<PassInput>, options = {}): WatchEvent[] {
    const now = at(this.minute);
    this.minute += 5;
    const out = applyPass(
      this.state,
      {
        now,
        members: null,
        pending: null,
        // As the real runner does: watching pending whenever a pending read is supplied
        pendingWatched: input.pending != null ? true : undefined,
        sessionExpiresAt: null,
        localDate: now.toISOString().slice(0, 10),
        localHour: now.getUTCHours(),
        ...input,
      },
      options
    );
    this.state = out.state;
    return out.events;
  }
}

const types = (events: WatchEvent[]) => events.map((e) => e.type);

describe("members: joins", () => {
  it("takes a silent baseline on the first complete read", () => {
    const sim = new Sim();
    const events = sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(events).toEqual([{ type: "baseline", members: 2, pending: null }]);
    expect(Object.keys(sim.state.members)).toEqual(["m1", "m2"]);
  });

  it("announces a new member exactly once", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1)]) });
    const events = sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(events).toEqual([{ type: "member_joined", member: member(2), viaPending: false }]);
    expect(sim.pass({ members: membersRead([member(1), member(2)]) })).toEqual([]);
  });

  it("announces a join seen on a partial read (being listed proves membership)", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1)]) });
    const events = sim.pass({
      members: membersRead([member(2)], { complete: false, problem: { kind: "http_error", detail: "page 2" } }),
    });
    expect(types(events)).toEqual(["member_joined"]);
  });

  it("does not baseline from a partial read, so unread pages never look like arrivals", () => {
    const sim = new Sim();
    const partial = membersRead([member(1)], { complete: false, problem: { kind: "pagination", detail: "x" } });
    expect(types(sim.pass({ members: partial }))).toEqual([]);
    expect(sim.state.membersBaselinedAt).toBeNull();
    expect(types(sim.pass({ members: membersRead([member(1), member(2), member(3)]) }))).toEqual(["baseline"]);
  });
});

describe("members: departures", () => {
  const three = [member(1), member(2), member(3)];

  it("announces a departure only after a second complete read confirms it", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    expect(sim.pass({ members: membersRead([member(1), member(2)]) })).toEqual([]);
    expect(sim.state.members.m3.missingPasses).toBe(1);

    const events = sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(types(events)).toEqual(["member_left"]);
    expect(events[0]).toMatchObject({ member: { id: "m3", name: "Persona Inventada 3" } });
    expect(sim.state.members.m3).toBeUndefined();
    expect(sim.state.departed.map((d) => d.id)).toEqual(["m3"]);
    expect(sim.pass({ members: membersRead([member(1), member(2)]) })).toEqual([]);
  });

  it("never announces a departure from partial reads, however many", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    const partial = membersRead([member(1)], { complete: false, problem: { kind: "count_mismatch", detail: "x" } });
    for (let i = 0; i < 10; i++) {
      expect(types(sim.pass({ members: partial })).filter((t) => t === "member_left")).toEqual([]);
    }
    expect(Object.keys(sim.state.members)).toHaveLength(3);
    expect(sim.state.members.m3.missingPasses).toBeUndefined();
  });

  it("never announces a departure from failed reads", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    for (let i = 0; i < 10; i++) sim.pass({ members: failedRead("network") });
    expect(Object.keys(sim.state.members)).toHaveLength(3);
    expect(sim.state.departed).toEqual([]);
  });

  it("partial reads in between do not count towards the confirmation", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    sim.pass({ members: membersRead([member(1), member(2)]) }); // missing once
    sim.pass({ members: membersRead([member(1)], { complete: false, problem: { kind: "http_error", detail: "x" } }) });
    expect(sim.state.members.m3.missingPasses).toBe(1);
    expect(types(sim.pass({ members: membersRead([member(1), member(2)]) }))).toEqual(["member_left"]);
  });

  it("cancels a pending departure when the member shows up again", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(sim.pass({ members: membersRead(three) })).toEqual([]);
    expect(sim.state.members.m3.missingPasses).toBeUndefined();
    // A later absence starts counting from zero
    expect(sim.pass({ members: membersRead([member(1), member(2)]) })).toEqual([]);
  });

  it("does not confirm a departure on two reads seconds apart", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    const gone = membersRead([member(1), member(2)]);
    const t = at(100);
    const quick = (seconds: number) => {
      const now = new Date(t.getTime() + seconds * 1000);
      const out = applyPass(sim.state, { now, members: gone, pending: null, sessionExpiresAt: null, localDate: "2026-12-14", localHour: 12 });
      sim.state = out.state;
      return out.events;
    };
    expect(quick(0)).toEqual([]);
    expect(quick(2)).toEqual([]); // second complete read, but only 2 s later
    expect(quick(30)).toEqual([]);
    expect(types(quick(200))).toEqual(["member_left"]);
  });

  it("honours a stricter confirmation setting", () => {
    const sim = new Sim();
    const opts = { confirmPasses: 3 };
    sim.pass({ members: membersRead(three) }, opts);
    expect(sim.pass({ members: membersRead([member(1)]) }, opts)).toEqual([]);
    expect(sim.pass({ members: membersRead([member(1)]) }, opts)).toEqual([]);
    expect(types(sim.pass({ members: membersRead([member(1)]) }, opts))).toEqual(["member_left", "member_left"]);
  });

  it("treats half the group vanishing at once as a bad read, not as departures", () => {
    const sim = new Sim();
    const twenty = Array.from({ length: 20 }, (_, i) => member(i + 1));
    sim.pass({ members: membersRead(twenty) });
    const few = twenty.slice(0, 8);
    for (let i = 0; i < 4; i++) {
      const events = sim.pass({ members: membersRead(few) });
      expect(types(events).filter((t) => t === "member_left")).toEqual([]);
    }
    expect(Object.keys(sim.state.members)).toHaveLength(20);
    expect(sim.state.health.members.lastProblem?.kind).toBe("suspicious");
  });

  it("a rejoining member is announced as new again", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(three) });
    sim.pass({ members: membersRead([member(1), member(2)]) });
    sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(types(sim.pass({ members: membersRead(three) }))).toEqual(["member_joined"]);
  });
});

describe("members: tiers", () => {
  it("announces upgrades, downgrades and cancellations", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1, "standard"), member(2, "premium")]) });
    expect(sim.state.tiersAvailable).toBe(true);

    let events = sim.pass({ members: membersRead([member(1, "vip"), member(2, "premium")]) });
    expect(events).toEqual([{ type: "tier_changed", member: member(1, "vip"), from: "standard", to: "vip" }]);

    events = sim.pass({ members: membersRead([member(1, "vip"), member(2, "standard")]) });
    expect(events).toEqual([{ type: "tier_changed", member: member(2, "standard"), from: "premium", to: "standard" }]);
    expect(sim.pass({ members: membersRead([member(1, "vip"), member(2, "standard")]) })).toEqual([]);
  });

  it("stays silent when tiers are simply not readable", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(sim.state.tiersAvailable).toBe(false);
    expect(sim.pass({ members: membersRead([member(1), member(2)]) })).toEqual([]);
    // Tier data appearing for the first time is not a "change"
    expect(sim.pass({ members: membersRead([member(1, "premium"), member(2, "standard")]) })).toEqual([]);
    // Tier data vanishing for everyone is Skool changing, not everybody cancelling
    expect(sim.pass({ members: membersRead([member(1), member(2)]) })).toEqual([]);
  });

  it("announces a single member losing their tier while others keep theirs", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1, "premium"), member(2, "vip")]) });
    const events = sim.pass({ members: membersRead([member(1), member(2, "vip")]) });
    expect(events).toEqual([{ type: "tier_changed", member: member(1), from: "premium", to: null }]);
  });
});

describe("pending requests", () => {
  const two = [member(1), member(2)];

  it("announces the first request after an empty list (the 2.2.x bug)", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([]) });
    expect(sim.state.pendingBaselinedAt).not.toBeNull();
    const events = sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) });
    expect(events).toEqual([{ type: "pending_new", pending: request(1) }]);
  });

  it("announces requests already waiting when the watcher starts", () => {
    const sim = new Sim();
    const events = sim.pass({ members: membersRead(two), pending: pendingRead([request(1), request(2)]) });
    expect(types(events)).toEqual(["baseline", "pending_new", "pending_new"]);
    expect(events[0]).toEqual({ type: "baseline", members: 2, pending: 2 });
  });

  it("announces each request once", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) });
    for (let i = 0; i < 5; i++) {
      expect(sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) })).toEqual([]);
    }
    expect(types(sim.pass({ members: membersRead(two), pending: pendingRead([request(1), request(2)]) }))).toEqual(["pending_new"]);
  });

  it("marks an approved request on the join announcement", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) });
    const approved: WatchedMember = { ...member(9), id: "p1" };
    const events = sim.pass({ members: membersRead([...two, approved]), pending: pendingRead([]) });
    expect(events).toEqual([
      { type: "member_joined", member: approved, viaPending: true },
      { type: "pending_gone", pending: expect.objectContaining({ id: "p1" }) },
    ]);
  });

  it("forgets a declined request after two reads, and announces it again if it comes back", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) });
    expect(sim.pass({ members: membersRead(two), pending: pendingRead([]) })).toEqual([]);
    expect(types(sim.pass({ members: membersRead(two), pending: pendingRead([]) }))).toEqual(["pending_gone"]);
    expect(types(sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) }))).toEqual(["pending_new"]);
  });

  it("one empty answer from the pending tab does not re-announce everybody", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([request(1), request(2)]) });
    expect(sim.pass({ members: membersRead(two), pending: pendingRead([]) })).toEqual([]); // hiccup
    expect(sim.pass({ members: membersRead(two), pending: pendingRead([request(1), request(2)]) })).toEqual([]);
    expect(sim.state.pending.p1.missingPasses).toBeUndefined();
  });

  it("turning pending watching off clears its failure, so summaries do not cry wolf", () => {
    const sim = new Sim();
    const failed = pendingRead([], { ok: false, complete: false, variant: null, problem: { kind: "pending_unavailable", detail: "x" } });
    sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) });
    for (let i = 0; i < 3; i++) sim.pass({ members: membersRead(two), pending: failed });
    expect(sim.state.health.pending.alertedAt).not.toBeNull();

    const events = sim.pass(
      { members: membersRead(two), pending: null, pendingWatched: false, localDate: "2026-12-15", localHour: 10 },
      { dailySummaryHour: 9 }
    );
    expect(events).toMatchObject([{ type: "daily_summary", healthy: true, pending: null }]);
    const snap = buildSnapshot(sim.state, at(999));
    expect(snap.counts.pending).toBeNull();
    expect(snap.pending).toEqual([]);
  });

  it("keeps known requests when the pending read fails, so nothing repeats afterwards", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) });
    const failed = pendingRead([], { ok: false, complete: false, variant: null, problem: { kind: "pending_unavailable", detail: "x" } });
    sim.pass({ members: membersRead(two), pending: failed });
    expect(Object.keys(sim.state.pending)).toEqual(["p1"]);
    expect(sim.pass({ members: membersRead(two), pending: pendingRead([request(1)]) })).toEqual([]);
  });
});

describe("failure alerts", () => {
  const two = [member(1), member(2)];

  it("alerts after three failed passes in a row, once", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    expect(sim.pass({ members: failedRead("network") })).toEqual([]);
    expect(sim.pass({ members: failedRead("network") })).toEqual([]);
    const events = sim.pass({ members: failedRead("network") });
    expect(events).toEqual([
      { type: "watch_failing", channel: "members", problem: { kind: "network", detail: "x" }, consecutive: 3, reminder: false },
    ]);
    expect(sim.pass({ members: failedRead("network") })).toEqual([]);
  });

  it("a good pass in between resets the count", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    sim.pass({ members: failedRead("blocked") });
    sim.pass({ members: failedRead("blocked") });
    sim.pass({ members: membersRead(two) });
    expect(sim.pass({ members: failedRead("blocked") })).toEqual([]);
    expect(sim.state.health.members.consecutiveFailures).toBe(1);
  });

  it("alerts at once when the session expires", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    const events = sim.pass({ members: failedRead("session_expired") });
    expect(events).toMatchObject([{ type: "watch_failing", problem: { kind: "session_expired" }, consecutive: 1 }]);
  });

  it("keeps the member list untouched through an expired session", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    for (let i = 0; i < 6; i++) sim.pass({ members: failedRead("session_expired") });
    expect(Object.keys(sim.state.members)).toEqual(["m1", "m2"]);
    expect(sim.state.membersBaselinedAt).not.toBeNull();
  });

  it("reminds every few hours while the failure lasts", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    sim.pass({ members: failedRead("session_expired") }); // alert
    let reminders = 0;
    for (let i = 0; i < 150; i++) {
      // 150 passes x 5 min = 12.5 h
      reminders += sim.pass({ members: failedRead("session_expired") }).filter((e) => e.type === "watch_failing").length;
    }
    expect(reminders).toBe(2);
  });

  it("alerts at once when a failure streak turns into an expired session", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    for (let i = 0; i < 3; i++) sim.pass({ members: failedRead("blocked") }); // alerted: firewall
    expect(sim.pass({ members: failedRead("blocked") })).toEqual([]);
    const events = sim.pass({ members: failedRead("session_expired") });
    expect(events).toMatchObject([{ type: "watch_failing", problem: { kind: "session_expired" }, reminder: false }]);
    expect(sim.pass({ members: failedRead("session_expired") })).toEqual([]);
  });

  it("the daily summary only says 'failing' once the user has been alerted, not on a blip", () => {
    const sim = new Sim();
    const opts = { dailySummaryHour: 0 };
    sim.pass({ members: membersRead(two), localDate: "2026-12-14" }, opts);
    const blip = sim.pass({ members: failedRead("network"), localDate: "2026-12-15" }, opts);
    expect(blip).toMatchObject([{ type: "daily_summary", healthy: true }]);
    sim.pass({ members: failedRead("network"), localDate: "2026-12-15" }, opts);
    sim.pass({ members: failedRead("network"), localDate: "2026-12-15" }, opts); // alerted now
    const bad = sim.pass({ members: failedRead("network"), localDate: "2026-12-16" }, opts);
    expect(bad).toMatchObject([{ type: "daily_summary", healthy: false }]);
  });

  it("says so when it works again", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    sim.pass({ members: failedRead("session_expired") });
    expect(sim.pass({ members: membersRead(two) })).toEqual([{ type: "watch_recovered", channel: "members" }]);
    expect(sim.pass({ members: membersRead(two) })).toEqual([]);
  });

  it("alerts when the list can never be read whole (departures silently disabled otherwise)", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two) });
    const partial = membersRead(two, { complete: false, problem: { kind: "count_mismatch", detail: "Read 2 but Skool reports 9" } });
    sim.pass({ members: partial });
    sim.pass({ members: partial });
    expect(types(sim.pass({ members: partial }))).toEqual(["watch_failing"]);
  });

  it("alerts separately when only the pending tab stops working", () => {
    const sim = new Sim();
    const failed = pendingRead([], { ok: false, complete: false, variant: null, problem: { kind: "pending_unavailable", detail: "x" } });
    sim.pass({ members: membersRead(two), pending: pendingRead([]) });
    sim.pass({ members: membersRead(two), pending: failed });
    sim.pass({ members: membersRead(two), pending: failed });
    const events = sim.pass({ members: membersRead(two), pending: failed });
    expect(events).toMatchObject([{ type: "watch_failing", channel: "pending" }]);
    expect(sim.state.health.members.consecutiveFailures).toBe(0);
  });

  it("warns once when the session is about to expire", () => {
    const sim = new Sim();
    const expires = new Date(T0 + 2 * 86_400_000);
    const events = sim.pass({ members: membersRead(two), sessionExpiresAt: expires });
    expect(events).toContainEqual({ type: "session_expiring", expiresAt: expires.toISOString(), daysLeft: 2 });
    expect(types(sim.pass({ members: membersRead(two), sessionExpiresAt: expires }))).toEqual([]);
    // Far-off expiry: no warning
    const sim2 = new Sim();
    expect(types(sim2.pass({ members: membersRead(two), sessionExpiresAt: new Date(T0 + 30 * 86_400_000) }))).toEqual(["baseline"]);
  });
});

describe("pending-only watching (membersHealthOnly)", () => {
  const two = [member(1), member(2)];

  it("never consumes member events, so a full watcher on the same state still announces them", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead(two), pending: pendingRead([]) }); // full watcher: baseline
    // The pending-only watcher happens to run first after a join and a departure
    const three = [member(1), member(3)];
    for (let i = 0; i < 3; i++) {
      const events = sim.pass({ members: membersRead(three), membersHealthOnly: true, pending: pendingRead([]) });
      expect(events).toEqual([]);
    }
    expect(Object.keys(sim.state.members)).toEqual(["m1", "m2"]);
    // The full watcher still sees and announces both
    expect(types(sim.pass({ members: membersRead(three), pending: pendingRead([]) }))).toEqual(["member_joined"]);
    expect(types(sim.pass({ members: membersRead(three), pending: pendingRead([]) }))).toEqual(["member_left"]);
  });

  it("still reports that the member list cannot be read, and does not baseline", () => {
    const sim = new Sim();
    const events = sim.pass({ members: failedRead("session_expired"), membersHealthOnly: true });
    expect(events).toMatchObject([{ type: "watch_failing", channel: "members" }]);
    sim.pass({ members: membersRead(two), membersHealthOnly: true, pending: pendingRead([request(1)]) });
    expect(sim.state.membersBaselinedAt).toBeNull();
    expect(Object.keys(sim.state.pending)).toEqual(["p1"]);
  });
});

describe("daily summary", () => {
  it("goes out once per day after the chosen hour", () => {
    const sim = new Sim();
    const two = [member(1, "premium"), member(2, "standard")];
    const opts = { dailySummaryHour: 9 };
    const day = (localDate: string, localHour: number) =>
      sim.pass({ members: membersRead(two), pending: pendingRead([]), localDate, localHour }, opts);

    expect(types(day("2026-12-14", 8))).toEqual(["baseline"]);
    const events = day("2026-12-14", 9);
    expect(events).toEqual([
      { type: "daily_summary", members: 2, pending: 0, byTier: { premium: 1, standard: 1 }, healthy: true, lastCompleteAt: expect.any(String) },
    ]);
    expect(day("2026-12-14", 15)).toEqual([]);
    expect(types(day("2026-12-15", 9))).toEqual(["daily_summary"]);
  });

  it("is off unless asked for", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1)]) });
    expect(sim.pass({ members: membersRead([member(1)]), localHour: 23 })).toEqual([]);
  });
});

describe("applyPass", () => {
  it("does not mutate the previous state", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1)]) });
    const before = JSON.stringify(sim.state);
    const prev = sim.state;
    sim.pass({ members: membersRead([member(1), member(2)]) });
    expect(JSON.stringify(prev)).toBe(before);
  });
});

describe("buildSnapshot", () => {
  it("exposes the stable contract other programs read", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1, "premium"), member(2, "standard"), member(3, "vip")]), pending: pendingRead([request(1)]) });
    sim.pass({ members: membersRead([member(1, "premium"), member(2, "standard")]), pending: pendingRead([request(1)]) });
    const snap = buildSnapshot(sim.state, at(60));

    expect(Object.keys(snap)).toEqual([
      "schemaVersion", "group", "groupName", "generatedAt", "read", "tiers", "counts", "members", "pending", "departed",
    ]);
    expect(snap.schemaVersion).toBe(1);
    expect(snap.read).toMatchObject({ healthy: true, consecutiveFailures: 0, problem: null });
    expect(snap.read.lastCompleteAt).toBe(at(5).toISOString());
    expect(snap.tiers).toEqual({ available: true });
    expect(snap.counts).toEqual({
      members: 3,
      pending: 1,
      byTier: { premium: 1, standard: 1, vip: 1 },
      departuresAwaitingConfirmation: 1,
    });
    expect(Object.keys(snap.members[0])).toEqual([
      "id", "handle", "name", "firstName", "lastName", "role", "tier", "joinedAt", "firstSeenAt", "lastSeenAt", "status",
    ]);
    expect(snap.members.find((m) => m.id === "m3")?.status).toBe("missing_unconfirmed");
    expect(snap.members.find((m) => m.id === "m1")).toMatchObject({ tier: "premium", joinedAt: "2026-12-01T00:00:00.000Z", status: "active" });
  });

  it("says tiers are unavailable instead of inventing them", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1)]) });
    const snap = buildSnapshot(sim.state, at(10));
    expect(snap.tiers).toEqual({ available: false });
    expect(snap.counts.byTier).toBeNull();
    expect(snap.counts.pending).toBeNull();
    expect(snap.members[0].tier).toBeNull();
  });

  it("reports the problem while failing and moves a confirmed departure to `departed`", () => {
    const sim = new Sim();
    sim.pass({ members: membersRead([member(1), member(2)]) });
    sim.pass({ members: membersRead([member(1)]) });
    sim.pass({ members: membersRead([member(1)]) });
    sim.pass({ members: failedRead("session_expired") });
    const snap = buildSnapshot(sim.state, at(60));
    expect(snap.read.healthy).toBe(false);
    expect(snap.read.problem).toMatchObject({ kind: "session_expired" });
    expect(snap.departed).toEqual([
      expect.objectContaining({ id: "m2", name: "Persona Inventada 2", leftDetectedAt: at(10).toISOString() }),
    ]);
    expect(snap.members.map((m) => m.id)).toEqual(["m1"]);
  });
});
