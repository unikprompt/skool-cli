import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseInterval } from "../src/core/interval.js";
import {
  buildLaunchAgentPlist,
  launchAgentCommand,
  launchAgentLabel,
  launchAgentPath,
  type LaunchAgentOptions,
} from "../src/core/launchd.js";
import { formatEvent, packMessages, stripHtml, type MessageContext } from "../src/core/watch-messages.js";
import {
  CorruptStateError,
  acquireLock,
  loadState,
  newWatchState,
  saveState,
  statePath,
} from "../src/core/watch-state.js";

describe("parseInterval", () => {
  it("parses seconds, minutes and hours", () => {
    expect(parseInterval("90s")).toBe(90_000);
    expect(parseInterval("5m")).toBe(300_000);
    expect(parseInterval("2h")).toBe(7_200_000);
  });

  it("never goes below one minute", () => {
    expect(parseInterval("10s")).toBe(60_000);
  });

  it("rejects nonsense instead of silently using a default", () => {
    expect(() => parseInterval("abc")).toThrow(/Invalid interval/);
    expect(() => parseInterval("")).toThrow();
    expect(() => parseInterval("5")).toThrow();
    expect(() => parseInterval("5 minutos")).toThrow();
  });
});

describe("LaunchAgent", () => {
  const opts: LaunchAgentOptions = {
    group: "grupo-de-prueba",
    intervalSeconds: 300,
    nodePath: "/opt/homebrew/bin/node",
    cliPath: "/Users/ejemplo/lib/node_modules/skool-cli/dist/cli.js",
    homeDir: "/Users/ejemplo",
    dataDir: "/Users/ejemplo/.skool-cli",
    extraArgs: ["--lang", "es", "--daily-summary", "9"],
  };

  it("names the agent after the group", () => {
    expect(launchAgentLabel("grupo-de-prueba")).toBe("com.skool-cli.watch.grupo-de-prueba");
    expect(launchAgentPath("grupo-de-prueba", "/Users/ejemplo")).toBe(
      "/Users/ejemplo/Library/LaunchAgents/com.skool-cli.watch.grupo-de-prueba.plist"
    );
    expect(launchAgentLabel("raro/../grupo")).toBe("com.skool-cli.watch.raro_.._grupo");
  });

  it("runs a single pass per launch with absolute paths", () => {
    expect(launchAgentCommand(opts)).toEqual([
      "/opt/homebrew/bin/node",
      "/Users/ejemplo/lib/node_modules/skool-cli/dist/cli.js",
      "watch", "-g", "grupo-de-prueba", "--once", "--lang", "es", "--daily-summary", "9",
    ]);
  });

  it("builds a plist with interval, run-at-load and log files", () => {
    const plist = buildLaunchAgentPlist(opts);
    expect(plist).toContain("<key>Label</key>\n  <string>com.skool-cli.watch.grupo-de-prueba</string>");
    expect(plist).toContain("<key>StartInterval</key>\n  <integer>300</integer>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<string>--once</string>");
    expect(plist).toContain("/Users/ejemplo/.skool-cli/logs/watch-grupo-de-prueba.launchd.log");
    expect(plist).toContain("<key>StandardErrorPath</key>");
    expect(plist).toContain("/opt/homebrew/bin:");
    expect(plist).not.toContain("KeepAlive");
  });

  it("carries no credentials", () => {
    const plist = buildLaunchAgentPlist(opts);
    expect(plist).not.toMatch(/TOKEN|PASSWORD|SKOOL_EMAIL|CHAT_ID/i);
    expect(plist).not.toContain("SKOOL_CLI_DATA_DIR");
    expect(buildLaunchAgentPlist({ ...opts, exportDataDir: true })).toContain("SKOOL_CLI_DATA_DIR");
  });

  it("escapes XML and enforces a one-minute floor", () => {
    const plist = buildLaunchAgentPlist({ ...opts, intervalSeconds: 5, homeDir: "/Users/a&b <c>" });
    expect(plist).toContain("/Users/a&amp;b &lt;c&gt;");
    expect(plist).toContain("<integer>60</integer>");
  });
});

describe("messages", () => {
  const ctx: MessageContext = { group: "Grupo <A&B>", lang: "es", now: new Date("2026-12-14T12:00:00Z") };
  const member = {
    id: "m1", handle: "persona-1", firstName: "Persona", lastName: "<b>Uno</b>", name: "Persona <b>Uno</b>",
    role: "member", tier: "premium", joinedAt: "2026-12-14T11:55:00.000Z",
  };

  it("escapes names and group so nobody can inject markup", () => {
    const text = formatEvent({ type: "member_joined", member, viaPending: false }, ctx)!;
    expect(text).toContain("Grupo &lt;A&amp;B&gt;");
    expect(text).toContain("Persona &lt;b&gt;Uno&lt;/b&gt; (@persona-1)");
    expect(text).toContain("Nivel: Premium");
    expect(text).toContain("Entró hace 5 min");
  });

  it("describes a departure with tier and dates", () => {
    const text = formatEvent(
      {
        type: "member_left",
        member: { id: "m1", handle: "persona-1", name: "Persona Uno", tier: "vip", joinedAt: "2026-12-01T00:00:00.000Z", leftDetectedAt: "2026-12-14T12:00:00.000Z" },
        missingSince: "2026-12-14T11:55:00.000Z",
      },
      ctx
    )!;
    expect(text).toContain("Salida en");
    expect(text).toContain("Nivel: Vip");
    expect(text).toContain("Miembro desde 2026-12-01");
  });

  it("omits the tier line when the tier is unknown", () => {
    const text = formatEvent({ type: "member_joined", member: { ...member, tier: null }, viaPending: false }, ctx)!;
    expect(text).not.toContain("Nivel");
  });

  it("explains every failure kind with a next step, in both languages", () => {
    const kinds = [
      "no_session", "session_expired", "no_access", "blocked", "network", "http_error",
      "structure_changed", "pagination", "count_mismatch", "suspicious", "pending_unavailable",
    ] as const;
    for (const lang of ["es", "en"] as const) {
      for (const kind of kinds) {
        const text = formatEvent(
          { type: "watch_failing", channel: "members", problem: { kind, detail: "x" }, consecutive: 3, reminder: false },
          { ...ctx, lang }
        )!;
        expect(text.split("\n").length).toBeGreaterThanOrEqual(4);
      }
    }
  });

  it("has a daily summary that flags trouble", () => {
    const ok = formatEvent({ type: "daily_summary", members: 12, pending: 2, byTier: { premium: 5, standard: 7 }, healthy: true, lastCompleteAt: null }, ctx)!;
    expect(ok).toContain("Miembros: 12");
    expect(ok).toContain("Standard: 7 · Premium: 5");
    expect(ok).toContain("Solicitudes pendientes: 2");
    expect(ok).toContain("Vigía funcionando");
    const bad = formatEvent({ type: "daily_summary", members: 12, pending: null, byTier: null, healthy: false, lastCompleteAt: "2026-12-14T06:00:00Z" }, ctx)!;
    expect(bad).toContain("El vigía está fallando");
    expect(bad).toContain("hace 6 h");
  });

  it("does not announce a request that simply went away", () => {
    expect(formatEvent({ type: "pending_gone", pending: { id: "p", handle: "h", name: "n", requestedAt: null, firstSeenAt: "x" } }, ctx)).toBeNull();
  });

  it("packs events into messages under Telegram's limit without splitting one", () => {
    const blocks = Array.from({ length: 10 }, (_, i) => `bloque ${i} ${"x".repeat(900)}`);
    const packed = packMessages(blocks);
    expect(packed.length).toBe(4);
    expect(packed.every((m) => m.length <= 3500)).toBe(true);
    expect(packed.join("\n\n")).toBe(blocks.join("\n\n"));
    expect(packMessages([])).toEqual([]);
    expect(packMessages(["y".repeat(9000)])[0].length).toBe(3500);
  });

  it("strips markup for console output", () => {
    expect(stripHtml("<b>Hola</b> &lt;mundo&gt; &amp; más")).toBe("Hola <mundo> & más");
  });
});

describe("state file", () => {
  let dir: string;
  let prevEnv: string | undefined;
  const GROUP = "grupo-de-prueba";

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

  it("is null for a group never watched", () => {
    expect(loadState(GROUP)).toBeNull();
  });

  it("round-trips and keeps a backup of the previous version", () => {
    const state = newWatchState(GROUP, new Date("2026-12-14T12:00:00Z"));
    saveState(state);
    state.groupName = "Segundo guardado";
    saveState(state);
    expect(loadState(GROUP)?.groupName).toBe("Segundo guardado");
    expect(JSON.parse(readFileSync(`${statePath(GROUP)}.bak`, "utf-8")).groupName).toBeNull();
  });

  it("refuses a damaged file rather than starting over", () => {
    saveState(newWatchState(GROUP, new Date()));
    writeFileSync(statePath(GROUP), "{{{");
    expect(() => loadState(GROUP)).toThrow(CorruptStateError);
    writeFileSync(statePath(GROUP), JSON.stringify({ version: 99, members: {} }));
    expect(() => loadState(GROUP)).toThrow(/unsupported version/);
  });

  it("keeps groups apart and file names safe", () => {
    expect(statePath("a/../b")).toBe(join(dir, "watch", "a_.._b.json"));
    saveState(newWatchState("uno", new Date()));
    expect(loadState("dos")).toBeNull();
  });

  it("allows one holder of the lock at a time", () => {
    const release = acquireLock(GROUP);
    expect(release).not.toBeNull();
    release?.();
    const again = acquireLock(GROUP);
    expect(again).not.toBeNull();
    again?.();
  });
});
