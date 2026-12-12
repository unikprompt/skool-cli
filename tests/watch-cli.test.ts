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
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void stdout.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function watchOnce(extra: Record<string, unknown> = {}) {
    stdout = [];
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
    return { code, doc: JSON.parse(stdout.join("\n")) as Record<string, any> };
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

  it("rejects bad options before touching the network", async () => {
    const { runWatchCommand } = await import("../src/commands/watch.js");
    for (const bad of [{ interval: "pronto" }, { confirmPasses: "1" }, { dailySummary: "25" }, { failThreshold: "0" }]) {
      await expect(
        runWatchCommand({ group: GROUP, interval: "5m", once: true, ...bad }, { watchPending: true, notifyMembers: true })
      ).rejects.toMatchObject({ code: 1 });
    }
    expect(requests).toHaveLength(0);
    expect(existsSync(join(dir, "watch"))).toBe(false);
  });

  it("--rebaseline archives the old state and starts over", async () => {
    await watchOnce();
    skool.addMembers(2, 70);
    const run = await watchOnce({ rebaseline: true });
    expect(run.doc.events.map((e: { type: string }) => e.type)).toEqual(["baseline"]);
    expect(run.doc.counts.members).toBe(5);
  });
});
