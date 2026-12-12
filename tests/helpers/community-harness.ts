/**
 * Runs the real commands (option parsing, SkoolClient, saved-session
 * cookies, state files) against the pretend community: only the network
 * (`fetch`), the calendar and `process.exit` are replaced.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { vi } from "vitest";
import { FakeCommunity, fakeAuthState } from "./fake-community.js";

export class Exit extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

export interface Harness {
  dir: string;
  site: FakeCommunity;
  /** Every request with the cookie header it carried */
  seen: Array<{ method: string; url: string; cookie: string | null }>;
  /** Move the calendar forward */
  advance(minutes: number): void;
  now(): number;
  /** Run one command; returns its exit code, what it printed, and the JSON it printed (if any) */
  cli(command: "inbox" | "inbox-done" | "inbox-doctor" | "thread" | "reply" | "whoami", args: string[]): Promise<{ code: number; out: string; err: string; doc: any }>;
  teardown(): void;
}

export function startHarness(startAt = "2026-12-14T15:00:00.000Z"): Harness {
  const dir = mkdtempSync(join(tmpdir(), "skool-community-"));
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of ["SKOOL_CLI_DATA_DIR", "SKOOL_GROUP"]) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.SKOOL_CLI_DATA_DIR = dir;

  const site = new FakeCommunity();
  writeFileSync(join(dir, "auth-state.json"), JSON.stringify(fakeAuthState(site.owner)));
  const seen: Harness["seen"] = [];
  let clock = Date.parse(startAt);
  let out: string[] = [];
  let err: string[] = [];

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  vi.resetModules();
  // Same pacing code, without the real waiting between requests
  vi.doMock("../../src/core/pacer.js", async (original) => ({
    ...(await original<typeof import("../../src/core/pacer.js")>()),
    DEFAULT_MIN_GAP_MS: 0,
  }));
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ method: init?.method ?? "GET", url, cookie: new Headers(init?.headers).get("cookie") });
    return site.http(url, init);
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Exit(code ?? 0);
  }) as never);
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, a?: unknown, b?: unknown) => {
    out.push(String(chunk));
    const done = typeof a === "function" ? a : b;
    if (typeof done === "function") (done as () => void)();
    return true;
  }) as never);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(`${args.join(" ")}\n`));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(`${args.join(" ")}\n`));

  return {
    dir,
    site,
    seen,
    advance(minutes) {
      clock += minutes * 60_000;
      vi.setSystemTime(clock);
    },
    now: () => clock,
    async cli(command, args) {
      out = [];
      err = [];
      const modules = {
        inbox: async () => (await import("../../src/commands/inbox.js")).inboxCommand,
        "inbox-done": async () => (await import("../../src/commands/inbox.js")).inboxDoneCommand,
        "inbox-doctor": async () => (await import("../../src/commands/inbox-doctor.js")).inboxDoctorCommand,
        thread: async () => (await import("../../src/commands/thread.js")).threadCommand,
        reply: async () => (await import("../../src/commands/reply.js")).replyCommand,
        whoami: async () => (await import("../../src/commands/whoami.js")).whoamiCommand,
      };
      // A fresh command each time: commander keeps option values between parses
      vi.resetModules();
      const cmd = await modules[command]();
      cmd.exitOverride();
      let code = -1;
      try {
        await cmd.parseAsync(args, { from: "user" });
      } catch (error) {
        if (!(error instanceof Exit)) throw error;
        code = error.code;
      }
      const text = out.join("");
      let doc: unknown = null;
      try {
        doc = JSON.parse(text);
      } catch {
        // Not JSON output
      }
      return { code, out: text, err: err.join(""), doc };
    },
    teardown() {
      vi.doUnmock("../../src/core/pacer.js");
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
