import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { performLogin, playwrightLoginDriver } from "../src/core/login-flow.js";

/**
 * The real browser driver against a pretend login site on this machine.
 * Runs wherever Playwright's Chromium is installed (`npx playwright install
 * chromium`); otherwise it is skipped. SKOOL_TEST_CHROMIUM can point at
 * another Chromium. Email, password and cookie values are invented.
 */

async function launch(): Promise<Browser | null> {
  for (const options of [{}, { executablePath: process.env.SKOOL_TEST_CHROMIUM }]) {
    if ("executablePath" in options && !options.executablePath) continue;
    try {
      return await chromium.launch({ headless: true, args: ["--no-sandbox"], ...options });
    } catch {
      // try the next way
    }
  }
  return null;
}

const browser = await launch();
const GOOD_PASSWORD = "clave-inventada-correcta";

describe.skipIf(!browser)("signing in with a real browser (pretend site)", () => {
  let server: Server;
  let base: string;
  let mode: "ok" | "firewall";
  let saves: number;

  const form = `<!doctype html><title>Skool: Log In</title><form method="post" action="/login">
    <input id="email" type="email" name="email"><input id="password" type="password" name="password">
    <button type="submit">Log in</button></form>`;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const signedIn = (req.headers.cookie ?? "").includes("auth_token=");
      const html = (body: string, status = 200, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
        res.end(body);
      };
      if (req.url?.startsWith("/login") && req.method === "GET") {
        if (mode === "firewall") return html(`<!doctype html><title>Human Verification</title><script>/* challenge.js */</script>`);
        // What a site does with somebody who is already in: no form, off to the home page
        if (signedIn) return html("", 302, { location: "/home?from=login" });
        return html(form);
      }
      if (req.url?.startsWith("/login") && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          const sent = new URLSearchParams(body);
          if (sent.get("password") === GOOD_PASSWORD) {
            return html("", 302, { location: "/home", "set-cookie": "auth_token=sesion-nueva-inventada; Path=/; HttpOnly" });
          }
          return html(form);
        });
        return;
      }
      return html(`<!doctype html><title>Grupo de Prueba</title><main>dentro</main>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    mode = "ok";
    saves = 0;
  });

  async function attempt(options: { password: string; carrySession?: boolean }) {
    const context = await (browser as Browser).newContext(
      options.carrySession
        ? { storageState: { cookies: [{ name: "auth_token", value: "sesion-vieja-inventada", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }], origins: [] } }
        : {}
    );
    const page = await context.newPage();
    const started = Date.now();
    const result = await performLogin(
      playwrightLoginDriver(page, context, { loginUrl: `${base}/login`, save: async () => void (saves += 1), settleMs: 0 }),
      "persona@ejemplo.test",
      options.password,
      { form: 1500, accept: 1500 }
    );
    const cookies = await context.cookies();
    await context.close();
    return { result, ms: Date.now() - started, hasCookie: cookies.some((c) => c.name === "auth_token") };
  }

  it("a clean browser gets the form, signs in and saves once", async () => {
    const { result, hasCookie } = await attempt({ password: GOOD_PASSWORD });
    expect(result).toEqual({ ok: true });
    expect(hasCookie).toBe(true);
    expect(saves).toBe(1);
  });

  it("a browser that carries a session never sees the form: it says so quickly instead of timing out", async () => {
    const { result, ms } = await attempt({ password: GOOD_PASSWORD, carrySession: true });
    expect(result).toMatchObject({
      ok: false,
      reason: "already_signed_in",
      where: { url: `${base}/home`, title: "Grupo de Prueba" },
    });
    expect(ms).toBeLessThan(10_000);
    expect(saves).toBe(0);
  });

  it("names a verification page", async () => {
    mode = "firewall";
    const { result } = await attempt({ password: GOOD_PASSWORD });
    expect(result).toMatchObject({ ok: false, reason: "blocked", where: { url: `${base}/login`, title: "Human Verification" } });
    expect(saves).toBe(0);
  });

  it("a wrong password stays on the login page and saves nothing", async () => {
    const { result, hasCookie } = await attempt({ password: "clave-equivocada" });
    expect(result).toMatchObject({ ok: false, reason: "rejected", where: { url: `${base}/login` } });
    expect(hasCookie).toBe(false);
    expect(saves).toBe(0);
  });
});
