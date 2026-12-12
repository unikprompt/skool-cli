import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FakeSkool, makePendingUser, makeUser } from "./helpers/fake-skool.js";

const GROUP = "grupo-de-prueba";
const FAKE_COOKIE = "galleta-falsa-de-prueba";
const FAKE_BOT_TOKEN = "000000:TOKEN-FALSO-DE-PRUEBA";

class Exit extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

/**
 * Drives the real `skool watch` command (option parsing, SkoolApi page
 * fetching with the saved cookies, Telegram client, state and log files)
 * with the network replaced by the pretend Skool and a pretend Telegram.
 */
describe("skool watch --once (command level)", () => {
  let dir: string;
  let skool: FakeSkool;
  let telegramTexts: string[];
  let selfStatus: number;
  let requests: { url: string; cookie: string | null }[];
  let stdout: string[];
  let clock: number;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-watch-cli-"));
    for (const k of ["SKOOL_CLI_DATA_DIR", "SKOOL_TELEGRAM_BOT_TOKEN", "SKOOL_TELEGRAM_CHAT_ID", "SKOOL_WATCH_LANG"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.SKOOL_CLI_DATA_DIR = dir;
    writeFileSync(
      join(dir, "auth-state.json"),
      JSON.stringify({
        cookies: [{ name: "auth_token", value: FAKE_COOKIE, domain: ".skool.com", path: "/", expires: 1900000000 }],
        origins: [],
      })
    );
    writeFileSync(join(dir, "telegram.json"), JSON.stringify({ botToken: FAKE_BOT_TOKEN, chatId: "12345" }));

    skool = new FakeSkool();
    skool.addMembers(3);
    telegramTexts = [];
    selfStatus = 200;
    requests = [];
    stdout = [];

    // Only the calendar is faked (timers stay real), so runs can be minutes apart
    clock = Date.parse("2026-12-14T15:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);

    vi.resetModules();
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({ url, cookie: headers.get("cookie") });
      const host = new URL(url).host;
      if (host === "www.skool.com") {
        if ((init?.method ?? "GET") !== "GET") throw new Error(`write attempted: ${init?.method} ${url}`);
        const r = skool.respond(url);
        return new Response(r.html, { status: r.status });
      }
      if (host === "api2.skool.com") {
        if (!url.endsWith("/self") || (init?.method ?? "GET") !== "GET") throw new Error(`unexpected API call: ${url}`);
        return new Response("{}", { status: selfStatus });
      }
      if (host === "api.telegram.org") {
        telegramTexts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return new Response('{"ok":true}', { status: 200 });
      }
      throw new Error(`unexpected host: ${host}`);
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Exit(code ?? 0);
    }) as never);
    // The command writes its JSON with process.stdout.write and waits for the
    // callback, so a pipe gets the whole document before the process exits
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, a?: unknown, b?: unknown) => {
      stdout.push(String(chunk));
      const done = typeof a === "function" ? a : b;
      if (typeof done === "function") (done as () => void)();
      return true;
    }) as never);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** Each run happens five minutes after the previous one, like under launchd */
  async function watchOnce(extra: Record<string, unknown> = {}) {
    stdout = [];
    clock += 5 * 60_000;
    vi.setSystemTime(clock);
    const { runWatchCommand } = await import("../src/commands/watch.js");
    let code = -1;
    try {
      await runWatchCommand(
        { group: GROUP, interval: "5m", once: true, lang: "es", json: true, ...extra },
        { watchPending: true, notifyMembers: true }
      );
    } catch (error) {
      if (!(error instanceof Exit)) throw error;
      code = error.code;
    }
    return { code, doc: JSON.parse(stdout.join("")) as Record<string, any> };
  }

  it("runs the three alerts through the real command and prints the stable JSON", async () => {
    let run = await watchOnce();
    expect(run.code).toBe(0);
    expect(run.doc).toMatchObject({ schemaVersion: 1, group: GROUP, status: "ok", groupName: "Grupo de Prueba" });
    expect(run.doc.counts).toMatchObject({ members: 3, pending: 0 });
    expect(run.doc.events.map((e: { type: string }) => e.type)).toEqual(["baseline"]);

    skool.pending = [makePendingUser(50)];
    skool.addMembers(1, 60);
    skool.removeMember(String(makeUser(1).id));
    run = await watchOnce();
    expect(run.doc.events.map((e: { type: string }) => e.type).sort()).toEqual(["member_joined", "pending_new"]);
    expect(run.doc.counts.departuresAwaitingConfirmation).toBe(1);

    run = await watchOnce();
    expect(run.doc.events.map((e: { type: string }) => e.type)).toEqual(["member_left"]);
    expect(run.doc.members.map((m: { joinedAt: string }) => typeof m.joinedAt)).toEqual(["string", "string", "string"]);
    expect(run.doc.departed).toHaveLength(1);

    const all = telegramTexts.join("\n---\n");
    expect(all.match(/Solicitud pendiente/g)).toHaveLength(1);
    expect(all.match(/Nuevo miembro/g)).toHaveLength(1);
    expect(all.match(/Salida en/g)).toHaveLength(1);

    // Nothing repeats on later runs
    await watchOnce();
    await watchOnce();
    expect(telegramTexts.join("\n").match(/Salida en/g)).toHaveLength(1);
  });

  it("sends the Skool cookie only to Skool, and only reads", async () => {
    await watchOnce();
    const skoolCalls = requests.filter((r) => new URL(r.url).host.endsWith("skool.com"));
    const otherCalls = requests.filter((r) => !new URL(r.url).host.endsWith("skool.com"));
    expect(skoolCalls.length).toBeGreaterThan(0);
    expect(skoolCalls.every((r) => r.cookie?.includes(FAKE_COOKIE))).toBe(true);
    expect(otherCalls.length).toBeGreaterThan(0);
    expect(otherCalls.every((r) => r.cookie === null)).toBe(true);
  });

  it("fails loudly on an expired session: exit code 2, Telegram alert, nothing leaked to the log", async () => {
    await watchOnce();
    skool.mode = "logged_out";
    selfStatus = 401;
    const run = await watchOnce();
    expect(run.code).toBe(2);
    expect(run.doc.status).toBe("failed");
    expect(run.doc.read).toMatchObject({ healthy: false, problem: { kind: "session_expired" } });
    expect(run.doc.counts.members).toBe(3);
    expect(telegramTexts.at(-1)).toContain("la sesión de Skool venció");

    const log = readFileSync(join(dir, "logs", `watch-${GROUP}.log`), "utf-8");
    expect(log).toContain("failed: members: read failed; problem: session_expired");
    expect(log).not.toContain(FAKE_COOKIE);
    expect(log).not.toContain(FAKE_BOT_TOKEN);
    expect(stdout.join("\n")).not.toContain(FAKE_BOT_TOKEN);
  });

  it("the session of another account: no_access, and the alert says to sign in with the owner's account", async () => {
    await watchOnce();
    // Skool accepts the session, but shows this account the group's public page
    skool.mode = "logged_out";
    selfStatus = 200;
    const run = await watchOnce();
    expect(run.code).toBe(2);
    expect(run.doc.read).toMatchObject({ healthy: false, problem: { kind: "no_access" } });
    expect(run.doc.read.problem.detail).toContain("Sign in with the account that owns the group (skool login --force)");
    const alert = telegramTexts.join("\n");
    expect(alert).toContain("la sesión está activa, pero es de una cuenta que no puede ver este grupo");
    expect(alert).toContain("Entra con la cuenta dueña del grupo: skool login --force");
    expect(alert).not.toContain("venció");
  });

  /** `skool watch-doctor`, with what it printed for a person or as JSON */
  async function doctor(args: string[]) {
    stdout = [];
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
    const { watchDoctorCommand } = await import("../src/commands/watch-doctor.js");
    watchDoctorCommand.exitOverride();
    let code = -1;
    try {
      await watchDoctorCommand.parseAsync(["-g", GROUP, ...args], { from: "user" });
    } catch (error) {
      if (!(error instanceof Exit)) throw error;
      code = error.code;
    }
    return { code, text: lines.join("\n"), json: stdout.join("") };
  }

  it("watch-doctor: a total that leaves the admins out is explained, not reported as a mismatch", async () => {
    // As on the live site: the owner alone, the page says 0 members and 1 admin
    skool.members = [makeUser(1, { role: "group-admin" })];
    skool.totalField = "totalMembers";
    skool.adminsApart = 1;
    skool.pendingParam = "t";

    const human = await doctor([]);
    expect(human.text).toContain("read: ok, complete");
    expect(human.text).toContain("count: 1 in 2 page(s); stop reason: empty_page");
    expect(human.text).toContain("Skool's own total: 0 member(s) besides 1 admin(s)");
    expect(human.text).toContain("leaves the admins out, so reading more people than it says is normal");
    expect(human.text).not.toContain("Skool reports 0");
    expect(human.text).not.toContain("count_mismatch");
    expect(human.text).toContain("URL variants tried: tab -> ignored; t -> accepted:0");

    vi.resetModules();
    const json = JSON.parse((await doctor(["--json"])).json) as Record<string, any>;
    expect(json.members).toMatchObject({ ok: true, complete: true, count: 1, declaredTotal: 0, declaredAdmins: 1, problem: null });
    expect(json.problems.filter((p: string) => p.startsWith("members"))).toEqual([]);
  });

  it("rejects bad options before touching Skool, and says so on Telegram when unattended", async () => {
    const { runWatchCommand } = await import("../src/commands/watch.js");
    const bads = [{ interval: "pronto" }, { confirmPasses: "1" }, { dailySummary: "25" }, { failThreshold: "0" }, { lang: "fr" }];
    for (const bad of bads) {
      await expect(
        runWatchCommand(
          { group: GROUP, interval: "5m", once: true, lang: "es", ...bad },
          { watchPending: true, notifyMembers: true }
        )
      ).rejects.toMatchObject({ code: 1 });
    }
    expect(requests.filter((r) => new URL(r.url).host.endsWith("skool.com"))).toHaveLength(0);
    expect(existsSync(join(dir, "watch", `${GROUP}.json`))).toBe(false);
    // Under launchd nobody sees the terminal: one Telegram alert (not five) and a line in the log
    expect(telegramTexts).toHaveLength(1);
    expect(telegramTexts[0]).toContain("no arranca");
    expect(readFileSync(join(dir, "logs", `watch-${GROUP}.log`), "utf-8")).toContain("configuration error");
  });

  it("a broken tier config file is reported the same way, then the alert clears once fixed", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "watch"), { recursive: true });
    writeFileSync(join(dir, "watch", `${GROUP}.config.json`), "{ esto no es json");
    const { runWatchCommand } = await import("../src/commands/watch.js");
    const run = () =>
      runWatchCommand({ group: GROUP, interval: "5m", once: true, lang: "es", json: true }, { watchPending: true, notifyMembers: true });
    await expect(run()).rejects.toMatchObject({ code: 1 });
    await expect(run()).rejects.toMatchObject({ code: 1 });
    expect(telegramTexts.filter((t) => t.includes("no arranca"))).toHaveLength(1);

    rmSync(join(dir, "watch", `${GROUP}.config.json`));
    expect((await watchOnce()).code).toBe(0);
    writeFileSync(join(dir, "watch", `${GROUP}.config.json`), "{ esto no es json");
    await expect(run()).rejects.toMatchObject({ code: 1 });
    expect(telegramTexts.filter((t) => t.includes("no arranca"))).toHaveLength(2);
  });

  it("an unexpected crash inside a pass is logged, alerted and exits 2", async () => {
    await watchOnce();
    const { mkdirSync } = await import("node:fs");
    // Every save of the state will now fail
    mkdirSync(join(dir, "watch", `${GROUP}.json.${process.pid}.tmp`), { recursive: true });
    skool.addMembers(1, 60);
    const run = await watchOnce();
    expect(run.code).toBe(2);
    expect(run.doc).toMatchObject({ schemaVersion: 1, group: GROUP, status: "failed" });
    expect(telegramTexts.filter((t) => t.includes("error inesperado"))).toHaveLength(1);
    expect(telegramTexts.filter((t) => t.includes("Nuevo miembro"))).toHaveLength(0);
    expect(readFileSync(join(dir, "logs", `watch-${GROUP}.log`), "utf-8")).toContain("unexpected error");
  });

  it("Telegram refusing the markup does not block the alert: it goes out as plain text", async () => {
    await watchOnce();
    vi.resetModules();
    const bodies: Record<string, unknown>[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (new URL(String(input)).host !== "api.telegram.org") return inner(input as never, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.parse_mode === "HTML") {
        return new Response('{"ok":false,"description":"Bad Request: can\'t parse entities"}', { status: 400 });
      }
      return new Response('{"ok":true}', { status: 200 });
    });
    skool.addMembers(1, 60);
    const run = await watchOnce();
    expect(run.code).toBe(0);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].parse_mode).toBeUndefined();
    expect(String(bodies[1].text)).toContain("Nuevo miembro en Grupo de Prueba");
    expect(String(bodies[1].text)).not.toContain("<b>");
    const state = JSON.parse(readFileSync(join(dir, "watch", `${GROUP}.json`), "utf-8"));
    expect(state.outbox).toEqual([]);
  });

  it("unattended and without Telegram, alerts stay queued instead of being lost on a screen nobody reads", async () => {
    rmSync(join(dir, "telegram.json"));
    await watchOnce();
    skool.addMembers(1, 60);
    const run = await watchOnce();
    expect(run.code).toBe(0);
    const state = JSON.parse(readFileSync(join(dir, "watch", `${GROUP}.json`), "utf-8"));
    expect(state.outbox.length).toBeGreaterThan(0);
    // Telegram gets configured: everything that waited goes out
    writeFileSync(join(dir, "telegram.json"), JSON.stringify({ botToken: FAKE_BOT_TOKEN, chatId: "12345" }));
    vi.resetModules();
    await watchOnce();
    expect(telegramTexts.join("\n")).toContain("Vigía iniciado");
    expect(telegramTexts.join("\n")).toContain("Nuevo miembro");
  });

  it("--rebaseline archives the old state and starts over", async () => {
    await watchOnce();
    skool.addMembers(2, 70);
    const run = await watchOnce({ rebaseline: true });
    expect(run.doc.events.map((e: { type: string }) => e.type)).toEqual(["baseline"]);
    expect(run.doc.counts.members).toBe(5);
  });

  it("opens the browser only for a firewall challenge, once per pass, never for an ordinary error", async () => {
    await watchOnce();
    const { SkoolApi } = await import("../src/core/skool-api.js");
    const refresh = vi
      .spyOn(SkoolApi.prototype, "refreshWafToken")
      .mockRejectedValue(new Error("no hay navegador en la prueba"));

    skool.mode = "http_500";
    let run = await watchOnce();
    expect(run.doc.read.problem.kind).toBe("http_error");
    expect(refresh).not.toHaveBeenCalled();

    skool.mode = "logged_out";
    selfStatus = 401;
    await watchOnce();
    expect(refresh).not.toHaveBeenCalled();

    skool.mode = "firewall";
    selfStatus = 200;
    run = await watchOnce();
    expect(run.doc.read.problem.kind).toBe("blocked");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("a session file caught half-written is a passing glitch, not 'your session expired'", async () => {
    await watchOnce();
    writeFileSync(join(dir, "auth-state.json"), '{"cookies":[{"name":"auth_tok');
    const run = await watchOnce();
    expect(run.code).toBe(2);
    expect(run.doc.read.problem.kind).toBe("network");
    expect(telegramTexts.join("\n")).not.toContain("venció");
    expect(telegramTexts.join("\n")).not.toContain("skool login");
  });

  it("no session file at all asks for a login right away", async () => {
    rmSync(join(dir, "auth-state.json"));
    const run = await watchOnce();
    expect(run.code).toBe(2);
    expect(run.doc.status).toBe("failed");
    expect(telegramTexts.join("\n")).toContain("skool login");
  });

  it("members-only mode reports no pending count it did not watch", async () => {
    const { runWatchCommand } = await import("../src/commands/watch.js");
    const runMode = async (mode: { watchPending: boolean; notifyMembers: boolean }) => {
      stdout = [];
      try {
        await runWatchCommand({ group: GROUP, interval: "5m", once: true, lang: "es", json: true }, mode);
      } catch (error) {
        if (!(error instanceof Exit)) throw error;
      }
      return JSON.parse(stdout.join("")) as Record<string, any>;
    };
    const membersOnly = await runMode({ watchPending: false, notifyMembers: true });
    expect(membersOnly.counts).toMatchObject({ members: 3, pending: null });
    expect(requests.some((r) => r.url.includes("pending"))).toBe(false);
  });
});
