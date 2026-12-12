import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { parseInterval } from "../src/core/interval.js";
import {
  buildLaunchAgentPlist,
  launchAgentCommand,
  launchAgentLabel,
  launchAgentPath,
  plistProgramPaths,
  stableNodePath,
  type LaunchAgentOptions,
} from "../src/core/launchd.js";
import { agentOptions } from "../src/commands/watch-service.js";
import {
  formatEvent,
  packMessages,
  stripHtml,
  truncate,
  wellFormed,
  type MessageContext,
} from "../src/core/watch-messages.js";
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

describe("LaunchAgent paths that survive upgrades", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-node-path-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("prefers a symlink on PATH over the versioned folder node reports", () => {
    // Like Homebrew: bin/node -> Cellar/node/23.1.0/bin/node
    const cellar = join(dir, "Cellar", "node", "23.1.0", "bin");
    const bin = join(dir, "bin");
    mkdirSync(cellar, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(cellar, "node"), "#!/bin/sh\n");
    chmodSync(join(cellar, "node"), 0o755);
    symlinkSync(join(cellar, "node"), join(bin, "node"));
    expect(stableNodePath(join(cellar, "node"), `/no/existe:${bin}`)).toBe(join(bin, "node"));
  });

  it("keeps node's own path when nothing on PATH points at it", () => {
    const other = join(dir, "otro");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "node"), "otro binario");
    expect(stableNodePath("/ruta/real/node", other)).toBe("/ruta/real/node");
    expect(stableNodePath("/ruta/real/node", undefined)).toBe("/ruta/real/node");
  });

  it("reads back the program paths of a plist, so status can check they still exist", () => {
    const plist = buildLaunchAgentPlist({
      group: "grupo-de-prueba",
      intervalSeconds: 300,
      nodePath: "/opt/homebrew/bin/node",
      cliPath: "/Users/ejemplo/Mis <cosas> & más/dist/cli.js",
      homeDir: "/Users/ejemplo",
      dataDir: "/Users/ejemplo/.skool-cli",
      extraArgs: [],
    });
    expect(plistProgramPaths(plist)).toEqual(["/opt/homebrew/bin/node", "/Users/ejemplo/Mis <cosas> & más/dist/cli.js"]);
    expect(plistProgramPaths("<plist></plist>")).toEqual([]);
  });

  it("refuses bad options at install time instead of failing unattended every five minutes", () => {
    const base = { group: "grupo-de-prueba", interval: "5m", pending: true };
    expect(() => agentOptions({ ...base, lang: "fr" })).toThrow(/--lang/);
    expect(() => agentOptions({ ...base, dailySummary: "25" })).toThrow(/--daily-summary/);
    expect(() => agentOptions({ ...base, dailySummary: "9am" })).toThrow(/--daily-summary/);
    expect(() => agentOptions({ ...base, interval: "pronto" })).toThrow(/Invalid interval/);
    const ok = agentOptions({ ...base, lang: "es", dailySummary: "09", pending: false });
    expect(ok.extraArgs).toEqual(["--lang", "es", "--daily-summary", "9", "--no-pending"]);
    expect(ok.intervalSeconds).toBe(300);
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
    // The message shows the date in the reader's own time zone, so the test
    // builds the instant from local time: noon on 1 December wherever it runs
    const joinedAt = new Date(2026, 11, 1, 12, 0, 0).toISOString();
    const text = formatEvent(
      {
        type: "member_left",
        member: { id: "m1", handle: "persona-1", name: "Persona Uno", tier: "vip", joinedAt, leftDetectedAt: "2026-12-14T12:00:00.000Z" },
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
  });

  it("shrinks one oversized event without breaking markup, entities or emoji", () => {
    const huge = `<b>Solicitud</b> de A &amp; B ${"🙂<&>".repeat(3000)}`;
    const [only] = packMessages([huge]);
    expect(only.length).toBeLessThanOrEqual(3500);
    expect(only.endsWith("…")).toBe(true);
    expect(only).not.toMatch(/<b>|<\/b>/); // tags dropped rather than left unclosed
    expect(only).not.toMatch(/&(?!amp;|lt;|gt;)/); // no entity cut in half
    expect(wellFormed(only)).toBe(only); // no emoji cut in half
    expect(only).toContain("A &amp; B");
  });

  it("cuts long answers by characters, never through an emoji", () => {
    expect(truncate("corto", 10)).toBe("corto");
    const cut = truncate("🙂".repeat(50), 10);
    expect(Array.from(cut)).toHaveLength(10);
    expect(wellFormed(cut)).toBe(cut);
    expect(wellFormed("a\uD83Db")).toBe("a\uFFFDb");
  });

  it("keeps a very long membership answer from crowding out the alert", () => {
    const text = formatEvent(
      {
        type: "pending_new",
        pending: {
          id: "p1",
          name: "Rosa Quintanilla",
          handle: "rosa-quintanilla",
          requestedAt: "2026-12-14T10:00:00.000Z",
          answers: [{ question: "¿Por qué quieres entrar? ".repeat(40), answer: "x".repeat(5000) }],
        },
      } as never,
      ctx
    );
    expect(text).not.toBeNull();
    expect((text as string).length).toBeLessThan(800);
    expect(text).toContain("Rosa Quintanilla");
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

  const lockFile = () => join(dir, "watch", `${GROUP}.lock`);

  it("the lock is free again after it is released", () => {
    const release = acquireLock(GROUP);
    expect(release).not.toBeNull();
    release?.();
    const again = acquireLock(GROUP);
    expect(again).not.toBeNull();
    again?.();
  });

  it("refuses the lock while another live process holds it", () => {
    mkdirSync(join(dir, "watch"), { recursive: true });
    const now = new Date("2026-12-14T15:00:00Z");
    // The parent process is alive and is not us
    writeFileSync(lockFile(), JSON.stringify({ pid: process.ppid, at: now.getTime() - 60_000, host: hostname() }));
    expect(acquireLock(GROUP, now)).toBeNull();
    expect(JSON.parse(readFileSync(lockFile(), "utf-8")).pid).toBe(process.ppid); // untouched
  });

  it("takes over a lock that is old, from a dead process, or dated in the future", () => {
    mkdirSync(join(dir, "watch"), { recursive: true });
    const now = new Date("2026-12-14T15:00:00Z");
    const cases = [
      { pid: process.ppid, at: now.getTime() - 3 * 3_600_000, host: hostname() }, // hung for hours
      { pid: 2 ** 22 + 12345, at: now.getTime() - 1000, host: hostname() }, // nobody has that pid
      { pid: process.ppid, at: now.getTime() + 3_600_000, host: hostname() }, // clock was wrong
    ];
    for (const held of cases) {
      writeFileSync(lockFile(), JSON.stringify(held));
      const release = acquireLock(GROUP, now);
      expect(release).not.toBeNull();
      release?.();
    }
  });

  it("releasing never removes a lock that now belongs to someone else", () => {
    const release = acquireLock(GROUP);
    writeFileSync(lockFile(), JSON.stringify({ pid: process.ppid, at: Date.now(), host: hostname() }));
    release?.();
    expect(JSON.parse(readFileSync(lockFile(), "utf-8")).pid).toBe(process.ppid);
  });
});
