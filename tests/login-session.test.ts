import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * `skool login` on a machine that already has a saved session.
 *
 * The browser is a pretend one that behaves like the site does: a browser
 * that carries a session is taken away from /login (no form), a browser
 * without one gets the form. Emails, passwords and cookie values are
 * invented; nothing here is a credential.
 */

const GOOD_PASSWORD = "clave-inventada-correcta";
const OLD_SESSION = JSON.stringify({
  cookies: [{ name: "auth_token", value: "sesion-vieja-inventada", domain: ".skool.com", path: "/", expires: 1900000000 }],
  origins: [],
});

class Exit extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

describe("skool login with a saved session", () => {
  let dir: string;
  let authPath: string;
  /** One entry per browser context opened: whether it was given the saved session */
  let contexts: Array<{ withSavedSession: boolean }>;
  /** What the site does: "ok", or a way of failing */
  let site: "ok" | "firewall" | "no_cookie";
  let selfStatus: number;
  let apiCalls: number;
  let out: string[];
  let err: string[];
  const savedEnv: Record<string, string | undefined> = {};

  function fakeBrowser() {
    return {
      newContext: async (options: { storageState?: string }) => {
        const signedIn = Boolean(options.storageState);
        contexts.push({ withSavedSession: signedIn });
        let url = "about:blank";
        let cookies: Array<{ name: string; value: string; domain: string }> = signedIn
          ? [{ name: "auth_token", value: "sesion-vieja-inventada", domain: ".skool.com" }]
          : [];
        let typed = { email: "", password: "" };
        const formVisible = () => url.endsWith("/login") && site !== "firewall";
        const locator = (selector: string) => ({
          first: () => ({
            waitFor: async () => {
              if (!formVisible()) throw new Error("locator.waitFor: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator");
            },
            fill: async (value: string) => {
              // This is what the old code ran into: a field that never shows up
              if (!formVisible()) throw new Error("locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator");
              if (selector.includes("email")) typed.email = value;
              else typed.password = value;
            },
            click: async () => {
              if (typed.password === GOOD_PASSWORD) {
                url = "https://www.skool.com/";
                if (site !== "no_cookie") cookies = [{ name: "auth_token", value: "sesion-nueva-inventada", domain: ".skool.com" }];
              }
            },
          }),
        });
        const page = {
          isClosed: () => false,
          setDefaultTimeout: () => {},
          goto: async (target: string) => {
            // A browser that is already signed in is taken away from the login page
            url = target.endsWith("/login") && signedIn ? "https://www.skool.com/" : target;
          },
          locator,
          waitForURL: async (check: (u: URL) => boolean) => {
            if (!check(new URL(url))) throw new Error("page.waitForURL: Timeout 30000ms exceeded.");
          },
          waitForTimeout: async () => {},
          url: () => url,
          title: async () => (site === "firewall" ? "Human Verification" : url.endsWith("/login") ? "Skool: Log In" : "Skool"),
          content: async () => (site === "firewall" ? "<script src='challenge.js'></script>" : "<html></html>"),
        };
        return {
          pages: () => [],
          newPage: async () => page,
          cookies: async () => cookies,
          storageState: async () => ({ cookies: cookies.map((c) => ({ ...c, path: "/", expires: 1950000000 })), origins: [] }),
          close: async () => {},
        };
      },
      close: async () => {},
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skool-login-"));
    authPath = join(dir, "auth-state.json");
    for (const k of ["SKOOL_CLI_DATA_DIR", "SKOOL_EMAIL", "SKOOL_PASSWORD"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.SKOOL_CLI_DATA_DIR = dir;
    writeFileSync(authPath, OLD_SESSION);
    contexts = [];
    site = "ok";
    selfStatus = 200;
    apiCalls = 0;
    out = [];
    err = [];

    vi.resetModules();
    vi.doMock("playwright", () => ({ chromium: { launch: async () => fakeBrowser() } }));
    vi.stubGlobal("fetch", async (input: string | URL) => {
      if (!String(input).endsWith("/self")) throw new Error(`unexpected request: ${input}`);
      apiCalls += 1;
      return new Response("{}", { status: selfStatus });
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Exit(code ?? 0);
    }) as never);
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  });

  afterEach(() => {
    vi.doUnmock("playwright");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function login(args: string[]): Promise<number> {
    const { loginCommand } = await import("../src/commands/login.js");
    loginCommand.exitOverride();
    try {
      await loginCommand.parseAsync(args, { from: "user" });
    } catch (error) {
      if (error instanceof Exit) return error.code;
      throw error;
    }
    return -1;
  }
  const savedCookie = () => (JSON.parse(readFileSync(authPath, "utf-8")) as { cookies: Array<{ value: string }> }).cookies[0]?.value;
  const all = () => [...out, ...err].join("\n");

  it("says a session is already active, with its expiry, and opens no browser", async () => {
    const code = await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD]);
    expect(code).toBe(0);
    expect(all()).toContain("A session is already active (it expires on 2030-03-17)");
    expect(all()).toContain("Use --force to sign in again");
    expect(contexts).toEqual([]);
    expect(readFileSync(authPath, "utf-8")).toBe(OLD_SESSION);
    // It did not even need the password
    out = [];
    expect(await login([])).toBe(0);
    expect(all()).toContain("already active");
  });

  it("--force signs in again from a browser that does not carry the saved session", async () => {
    const code = await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD, "--force"]);
    expect(code).toBe(0);
    expect(all()).toContain("OK: Logged in successfully");
    // The one browser opened was a clean one: this is what the timeout on the Mac was about
    expect(contexts).toEqual([{ withSavedSession: false }]);
    expect(apiCalls).toBe(0);
    expect(savedCookie()).toBe("sesion-nueva-inventada");
    if (process.platform !== "win32") expect(statSync(authPath).mode & 0o777).toBe(0o600);
    // No half-written leftovers
    expect(readdirSync(dir)).toEqual(["auth-state.json"]);
  });

  it("signs in again on its own when Skool no longer accepts the saved session", async () => {
    selfStatus = 401;
    const code = await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD]);
    expect(code).toBe(0);
    expect(all()).toContain("no longer accepted");
    expect(contexts).toEqual([{ withSavedSession: false }]);
    expect(savedCookie()).toBe("sesion-nueva-inventada");
  });

  it("signs in again when the saved session could not be checked, keeping it unless the new one works", async () => {
    selfStatus = 202; // the firewall answered instead of Skool
    const code = await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD]);
    expect(code).toBe(0);
    expect(all()).toContain("Could not check whether the saved session still works");
    expect(savedCookie()).toBe("sesion-nueva-inventada");
  });

  it("keeps the saved session, byte for byte, when the new sign-in is rejected", async () => {
    const code = await login(["--email", "persona@ejemplo.test", "--password", "clave-equivocada", "--force"]);
    expect(code).toBe(1);
    expect(all()).toContain("FAIL: Login failed. Skool did not accept the sign-in");
    expect(all()).toContain("The page ended at https://www.skool.com/login");
    expect(all()).toContain("The saved session was not changed");
    expect(all()).not.toContain("clave-equivocada");
    expect(readFileSync(authPath, "utf-8")).toBe(OLD_SESSION);
    expect(readdirSync(dir)).toEqual(["auth-state.json"]);
  });

  it("explains a firewall page in one message, with where it ended and no stack trace", async () => {
    site = "firewall";
    const code = await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD, "--force"]);
    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain("A firewall or verification page stood in the way");
    expect(err[0]).toContain('The page ended at https://www.skool.com/login (title: "Human Verification")');
    expect(err[0]).not.toContain("Call log");
    expect(err[0]).not.toMatch(/\n\s+at /);
    expect(readFileSync(authPath, "utf-8")).toBe(OLD_SESSION);
  });

  it("does not save a sign-in that left no session cookie", async () => {
    site = "no_cookie";
    expect(await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD, "--force"])).toBe(1);
    expect(all()).toContain("did not open a session");
    expect(readFileSync(authPath, "utf-8")).toBe(OLD_SESSION);
  });

  it("after a failed sign-in the same process goes back to using the saved session", async () => {
    const { SkoolClient } = await import("../src/core/skool-client.js");
    const client = new SkoolClient();
    const failed = await client.login("persona@ejemplo.test", "clave-equivocada");
    expect(failed).toMatchObject({ success: false, code: "rejected" });
    // The next thing that opens the browser (here: the session check) carries the saved session again
    await client.checkSession("grupo-de-prueba").catch(() => undefined);
    expect(contexts).toEqual([{ withSavedSession: false }, { withSavedSession: true }]);

    const worked = await client.login("persona@ejemplo.test", GOOD_PASSWORD);
    expect(worked).toMatchObject({ success: true });
    expect(contexts[2]).toEqual({ withSavedSession: false });
    await client.close();
  });

  it("signs in on a machine with no saved session at all", async () => {
    rmSync(authPath);
    const code = await login(["--email", "persona@ejemplo.test", "--password", GOOD_PASSWORD]);
    expect(code).toBe(0);
    expect(apiCalls).toBe(0);
    expect(existsSync(authPath)).toBe(true);
    expect(savedCookie()).toBe("sesion-nueva-inventada");
  });

  it("asks for email and password when they are missing and a sign-in is needed", async () => {
    rmSync(authPath);
    expect(await login([])).toBe(1);
    expect(all()).toContain("Email and password required");
    expect(contexts).toEqual([]);
  });
});
