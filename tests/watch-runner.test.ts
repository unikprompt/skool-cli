import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { archiveState, loadTierConfig, runPass, type RunnerDeps, type RunnerOptions } from "../src/core/watch-runner.js";
import { acquireLock, loadState, statePath, tierConfigPath, watchDir } from "../src/core/watch-state.js";
import { FakeSkool, FakeTelegram, makePendingUser, makeUser } from "./helpers/fake-skool.js";

const GROUP = "grupo-de-prueba";

/**
 * End-to-end passes against the pretend Skool and Telegram, with the real
 * state file on a temp disk. `restart()` throws away everything in memory,
 * which is what a reboot or a new launchd run looks like.
 */
describe("runPass (end to end)", () => {
  let dir: string;
  let prevEnv: string | undefined;
  let skool: FakeSkool;
  let telegram: FakeTelegram;
  let clock: number;
  let logs: string[];
  let printed: string[];
  let sessionExpiresAt: Date | null;

  const deps = (over: Partial<RunnerDeps> = {}): RunnerDeps => ({
    fetchPage: skool.fetchPage,
    checkSession: skool.checkSession,
    getSessionInfo: () => ({ hasAuthCookie: true, expiresAt: sessionExpiresAt }),
    send: telegram.send,
    now: () => new Date(clock),
    log: (m) => logs.push(m),
    print: (t) => printed.push(t),
    pageDelayMs: 0,
    ...over,
  });
  const options = (over: Partial<RunnerOptions> = {}): RunnerOptions => ({
    group: GROUP,
    watchPending: true,
    notifyMembers: true,
    lang: "es",
    tier: null,
    pass: {},
    ...over,
  });
  /** One pass, five minutes after the previous one, with nothing kept in memory */
  const pass = async (o: Partial<RunnerOptions> = {}, d: Partial<RunnerDeps> = {}) => {
    clock += 5 * 60_000;
    return runPass(deps(d), options(o));
  };

  beforeEach(() => {
    prevEnv = process.env.SKOOL_CLI_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "skool-watch-test-"));
    process.env.SKOOL_CLI_DATA_DIR = dir;
    skool = new FakeSkool();
    telegram = new FakeTelegram();
    clock = Date.parse("2026-12-14T15:00:00Z");
    logs = [];
    printed = [];
    sessionExpiresAt = null;
    skool.addMembers(3);
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.SKOOL_CLI_DATA_DIR;
    else process.env.SKOOL_CLI_DATA_DIR = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  it("first pass: takes the baseline and says the watcher started", async () => {
    const report = await pass();
    expect(report.status).toBe("ok");
    expect(report.snapshot?.counts).toMatchObject({ members: 3, pending: 0 });
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0]).toContain("Vigía iniciado en Grupo de Prueba");
    expect(telegram.sent[0]).toContain("3 miembro(s), 0 solicitud(es) pendiente(s)");
  });

  it("ALERT 1: a new pending request, even when the list was empty before", async () => {
    await pass();
    skool.pending = [makePendingUser(50, [{ question: "¿Qué bróker usas?", answer: "Uno de prueba" }])];
    await pass();
    const alerts = telegram.matching("Solicitud pendiente");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Lucía Cifuentes 50 (@lucia-cifuentes-50)");
    expect(alerts[0]).toContain("¿Qué bróker usas?");
    expect(alerts[0]).toContain("Uno de prueba");
  });

  it("ALERT 2: a member who joins", async () => {
    await pass();
    skool.addMembers(1, 60);
    await pass();
    const alerts = telegram.matching("Nuevo miembro");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Lucía Echeverri 60");
  });

  it("ALERT 3: a member who leaves, only after a second pass confirms it", async () => {
    await pass();
    const leaver = makeUser(2);
    skool.removeMember(String(leaver.id));

    await pass();
    expect(telegram.matching("Salida")).toHaveLength(0);

    await pass();
    const alerts = telegram.matching("Salida");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Sofía Cifuentes 2");

    const snap = (await pass()).snapshot;
    expect(snap?.counts.members).toBe(2);
    expect(snap?.departed.map((d) => d.id)).toEqual([leaver.id]);
  });

  it("never repeats an alert, across many passes and restarts", async () => {
    await pass();
    skool.pending = [makePendingUser(50)];
    skool.addMembers(1, 60);
    skool.removeMember(String(makeUser(1).id));
    for (let i = 0; i < 12; i++) await pass();
    expect(telegram.matching("Solicitud pendiente")).toHaveLength(1);
    expect(telegram.matching("Nuevo miembro")).toHaveLength(1);
    expect(telegram.matching("Salida")).toHaveLength(1);
    expect(telegram.matching("Vigía iniciado")).toHaveLength(1);
  });

  it("an approved request is announced as a join, not as a departure of the request", async () => {
    await pass();
    skool.pending = [makePendingUser(50)];
    await pass();
    skool.pending = [];
    skool.addMembers(1, 50);
    await pass();
    const joins = telegram.matching("Nuevo miembro");
    expect(joins).toHaveLength(1);
    expect(joins[0]).toContain("Su solicitud fue aprobada");
    expect(telegram.matching("Salida")).toHaveLength(0);
  });

  it("reads a big group across pages and still detects one departure", async () => {
    skool.addMembers(120, 100);
    await pass();
    expect(loadState(GROUP) && Object.keys(loadState(GROUP)!.members)).toHaveLength(123);
    skool.removeMember(String(makeUser(150).id));
    await pass();
    await pass();
    expect(telegram.matching("Salida")).toHaveLength(1);
    expect(telegram.matching("Nuevo miembro")).toHaveLength(0);
  });

  it("does not lose alerts when Telegram is down: they wait and go out later, once", async () => {
    await pass();
    telegram.down = true;
    skool.pending = [makePendingUser(50)];
    skool.addMembers(1, 60);
    const during = await pass();
    expect(during.queued).toBe(1);
    expect(telegram.matching("Solicitud pendiente")).toHaveLength(0);

    await pass(); // still down, nothing new: must not queue duplicates
    expect(loadState(GROUP)?.outbox).toHaveLength(1);

    telegram.down = false;
    const after = await pass();
    expect(after.queued).toBe(0);
    expect(telegram.matching("Solicitud pendiente")).toHaveLength(1);
    expect(telegram.matching("Nuevo miembro")).toHaveLength(1);
  });

  it("does not lose alerts when the program dies before sending them", async () => {
    await pass();
    skool.addMembers(1, 60);
    // The process is killed while talking to Telegram
    await expect(
      pass({}, { send: async () => { throw new Error("killed"); } })
    ).rejects.toThrow("killed");
    expect(telegram.matching("Nuevo miembro")).toHaveLength(0);
    // The alert was already on disk next to the snapshot that produced it
    expect(loadState(GROUP)?.outbox).toHaveLength(1);

    await pass(); // next launchd run
    expect(telegram.matching("Nuevo miembro")).toHaveLength(1);
    await pass();
    expect(telegram.matching("Nuevo miembro")).toHaveLength(1);
  });

  it("session expiry: alerts at once, keeps the member list, announces nothing false, recovers", async () => {
    await pass();
    skool.mode = "logged_out";
    skool.sessionValid = "expired";

    const failed = await pass();
    expect(failed.status).toBe("failed");
    const alerts = telegram.matching("no puede leer");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("la sesión de Skool venció");
    expect(alerts[0]).toContain("skool login");

    for (let i = 0; i < 10; i++) await pass();
    expect(telegram.matching("no puede leer")).toHaveLength(1); // no spam
    expect(telegram.matching("Salida")).toHaveLength(0);
    expect(Object.keys(loadState(GROUP)!.members)).toHaveLength(3);

    skool.mode = "ok";
    skool.sessionValid = "valid";
    const back = await pass();
    expect(back.status).toBe("ok");
    expect(telegram.matching("volvió a leer")).toHaveLength(1);
    expect(telegram.matching("Vigía iniciado")).toHaveLength(1); // no second baseline
  });

  it("repeated read failures: alerts after three in a row", async () => {
    await pass();
    skool.mode = "firewall";
    await pass();
    await pass();
    expect(telegram.matching("no puede leer")).toHaveLength(0);
    await pass();
    const alerts = telegram.matching("no puede leer");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Lecturas fallidas seguidas: 3");
  });

  it("Skool redesigning the page is reported, not read as an empty group", async () => {
    await pass();
    skool.mode = "redesigned";
    for (let i = 0; i < 3; i++) await pass();
    expect(telegram.matching("Skool cambió la página de miembros")).toHaveLength(1);
    expect(Object.keys(loadState(GROUP)!.members)).toHaveLength(3);
  });

  it("warns before the session expires", async () => {
    sessionExpiresAt = new Date(clock + 2 * 86_400_000);
    await pass();
    await pass();
    expect(telegram.matching("La sesión de Skool vence en")).toHaveLength(1);
  });

  it("pending tab not found: members keep working and the gap is reported", async () => {
    skool.pendingParam = null;
    const first = await pass();
    expect(first.status).toBe("degraded");
    skool.addMembers(1, 60);
    await pass();
    await pass();
    expect(telegram.matching("Nuevo miembro")).toHaveLength(1);
    expect(telegram.matching("no se encuentra la pestaña de solicitudes pendientes")).toHaveLength(1);
    expect(telegram.matching("Solicitud pendiente en")).toHaveLength(0);
  });

  it("remembers which pending URL worked", async () => {
    skool.pendingParam = "t";
    await pass();
    expect(loadState(GROUP)?.pendingVariant).toBe("t");
    skool.requests = [];
    await pass();
    expect(skool.requests.some((u) => u.includes("tab=pending"))).toBe(false);
  });

  it("tiers: announces a change when a tier field is configured", async () => {
    skool.members = [makeUser(1, { tier: "Premium" }), makeUser(2)];
    const tier = { field: "member.metadata.tierName", whenMissing: "standard" };
    const first = await pass({ tier });
    expect(first.snapshot?.counts.byTier).toEqual({ premium: 1, standard: 1 });

    skool.members = [makeUser(1), makeUser(2, { tier: "VIP" })];
    await pass({ tier });
    const changes = telegram.matching("Cambio de nivel");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toContain("Premium → Standard");
    expect(changes[0]).toContain("Standard → Vip");
  });

  it("without tier config the snapshot says tiers are unavailable", async () => {
    skool.members = [makeUser(1, { tier: "Premium" }), makeUser(2)];
    const report = await pass();
    expect(report.snapshot?.tiers.available).toBe(false);
    expect(report.snapshot?.members.every((m) => m.tier === null)).toBe(true);
  });

  it("a damaged state file stops the watcher loudly instead of starting over", async () => {
    await pass();
    writeFileSync(statePath(GROUP), "{ esto no es json");
    rmSync(`${statePath(GROUP)}.bak`, { force: true });

    const report = await pass();
    expect(report.status).toBe("state_error");
    expect(telegram.matching("está detenido")).toHaveLength(1);
    await pass();
    expect(telegram.matching("está detenido")).toHaveLength(1);
    expect(telegram.matching("Vigía iniciado")).toHaveLength(1);

    archiveState(GROUP, new Date(clock));
    expect((await pass()).status).toBe("ok");
    expect(telegram.matching("Vigía iniciado")).toHaveLength(2);
  });

  it("falls back to the backup when only the main state file is damaged", async () => {
    await pass();
    await pass();
    writeFileSync(statePath(GROUP), "");
    const report = await pass();
    expect(report.status).toBe("ok");
    expect(telegram.matching("Vigía iniciado")).toHaveLength(1);
  });

  it("skips the pass when another one holds the lock", async () => {
    await pass();
    const state = loadState(GROUP);
    writeFileSync(join(watchDir(), `${GROUP}.lock`), JSON.stringify({ pid: process.ppid, at: clock, host: hostname() }));
    const report = await pass();
    expect(report.status).toBe("locked");
    expect(loadState(GROUP)?.lastRunAt).toBe(state?.lastRunAt);
  });

  it("takes over a stale lock and releases its own", async () => {
    await pass();
    writeFileSync(join(watchDir(), `${GROUP}.lock`), JSON.stringify({ pid: 999999, at: clock - 3_600_000, host: "otra" }));
    expect((await pass()).status).toBe("ok");
    expect(existsSync(join(watchDir(), `${GROUP}.lock`))).toBe(false);
    const release = acquireLock(GROUP);
    expect(release).not.toBeNull();
    release?.();
  });

  it("without Telegram, alerts are printed and the outbox does not grow", async () => {
    await pass({}, { send: null });
    skool.addMembers(1, 60);
    const report = await pass({}, { send: null });
    expect(report.queued).toBe(0);
    expect(printed.join("\n")).toContain("Nuevo miembro en Grupo de Prueba");
    expect(printed.join("\n")).not.toContain("<b>");
  });

  it("pending-only mode announces requests but not joins", async () => {
    await pass({ notifyMembers: false });
    skool.addMembers(1, 60);
    skool.pending = [makePendingUser(50)];
    await pass({ notifyMembers: false });
    expect(telegram.matching("Solicitud pendiente")).toHaveLength(1);
    expect(telegram.matching("Nuevo miembro")).toHaveLength(0);
    expect(telegram.matching("Vigía iniciado")).toHaveLength(0);
  });

  it("members-only mode never touches the pending tab", async () => {
    await pass({ watchPending: false });
    expect(skool.requests.some((u) => u.includes("pending"))).toBe(false);
    expect(loadState(GROUP)?.pendingBaselinedAt).toBeNull();
  });

  it("English alerts", async () => {
    await pass({ lang: "en" });
    skool.addMembers(1, 60);
    await pass({ lang: "en" });
    expect(telegram.matching("New member in Grupo de Prueba")).toHaveLength(1);
  });

  it("is read-only: every request is a page read of the group's members list", async () => {
    skool.pending = [makePendingUser(50)];
    await pass();
    skool.addMembers(1, 60);
    await pass();
    expect(skool.requests.length).toBeGreaterThan(0);
    for (const url of skool.requests) {
      expect(url).toMatch(new RegExp(`^https://www\\.skool\\.com/${GROUP}/-/members(\\?|$)`));
    }
  });

  it("keeps the state file private to the user and logs counts, not names", async () => {
    skool.pending = [makePendingUser(50)];
    await pass();
    skool.addMembers(1, 60);
    await pass();
    if (process.platform !== "win32") {
      expect(statSync(statePath(GROUP)).mode & 0o077).toBe(0);
    }
    const allLogs = logs.join("\n");
    expect(allLogs).toContain("members: 4 read, complete");
    expect(allLogs).toContain("member_joined=1");
    for (const m of skool.members) expect(allLogs).not.toContain(String(m.firstName));
  });

  it("many joins at once are grouped into few messages", async () => {
    await pass();
    skool.addMembers(40, 200);
    await pass();
    const joins = telegram.matching("Nuevo miembro");
    expect(joins.length).toBeLessThanOrEqual(2);
    expect(joins.join("\n").match(/Nuevo miembro/g)).toHaveLength(40);
    for (const m of telegram.sent) expect(m.length).toBeLessThanOrEqual(4096);
  });
});

describe("tier config file", () => {
  let dir: string;
  let prevEnv: string | undefined;
  beforeEach(() => {
    prevEnv = process.env.SKOOL_CLI_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "skool-watch-test-"));
    process.env.SKOOL_CLI_DATA_DIR = dir;
  });
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.SKOOL_CLI_DATA_DIR;
    else process.env.SKOOL_CLI_DATA_DIR = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  it("is optional", () => {
    expect(loadTierConfig(GROUP)).toBeNull();
  });

  it("is read when present and rejected when malformed", () => {
    mkdirSync(watchDir(), { recursive: true });
    writeFileSync(tierConfigPath(GROUP), JSON.stringify({ tier: { field: "member.metadata.tierName", map: { a: "premium" } } }));
    expect(loadTierConfig(GROUP)).toEqual({ field: "member.metadata.tierName", map: { a: "premium" } });
    writeFileSync(tierConfigPath(GROUP), JSON.stringify({ tier: {} }));
    expect(() => loadTierConfig(GROUP)).toThrow(/tier\.field/);
    expect(readFileSync(tierConfigPath(GROUP), "utf-8")).toContain("tier");
  });
});
