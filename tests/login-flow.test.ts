import { describe, it, expect } from "vitest";
import { describeWhere, diagnoseMissingForm, performLogin, type LoginDriver } from "../src/core/login-flow.js";

const LOGIN = "https://www.skool.com/login";

/** A pretend browser on a pretend login page. The password here is invented. */
function fakeDriver(overrides: Partial<LoginDriver> & { page?: { url: string; title: string; html: string } } = {}) {
  const calls: string[] = [];
  const page = overrides.page ?? { url: LOGIN, title: "Skool: Log In", html: "<form><input type=email></form>" };
  const driver: LoginDriver = {
    open: async () => void calls.push("open"),
    emailFieldVisible: async () => true,
    submit: async () => void calls.push("submit"),
    leftLogin: async () => true,
    state: async () => page,
    hasSessionCookie: async () => true,
    save: async () => void calls.push("save"),
    ...overrides,
  };
  return { driver, calls };
}

describe("signing in", () => {
  it("fills the form, waits for Skool to accept it, and only then saves the session", async () => {
    const { driver, calls } = fakeDriver();
    expect(await performLogin(driver, "persona@ejemplo.test", "clave-inventada")).toEqual({ ok: true });
    expect(calls).toEqual(["open", "submit", "save"]);
  });

  it("says the browser already counts as signed in when Skool skips the login form", async () => {
    const { driver, calls } = fakeDriver({
      emailFieldVisible: async () => false,
      page: { url: "https://www.skool.com/mi-grupo?ref=abc&token=secreto#x", title: "Mi Grupo", html: "<main>contenido del grupo</main>" },
    });
    const result = await performLogin(driver, "persona@ejemplo.test", "clave-inventada");
    expect(result).toMatchObject({
      ok: false,
      reason: "already_signed_in",
      where: { url: "https://www.skool.com/mi-grupo", title: "Mi Grupo" },
    });
    if (result.ok) return;
    expect(result.message).toContain("already signed in");
    expect(result.message).toContain('The page ended at https://www.skool.com/mi-grupo (title: "Mi Grupo")');
    expect(result.message).toContain("The saved session was not changed");
    // Where it ended, never what the page said or what the address carried
    expect(result.message).not.toContain("secreto");
    expect(result.message).not.toContain("contenido del grupo");
    expect(calls).toEqual(["open"]);
  });

  it("says a firewall stood in the way, before or after sending the form", async () => {
    const challenge = { url: LOGIN, title: "Human Verification", html: "<script src='https://x.awswaf.com/challenge.js'></script>" };
    const before = await performLogin(fakeDriver({ emailFieldVisible: async () => false, page: challenge }).driver, "a@b.test", "x");
    expect(before).toMatchObject({ ok: false, reason: "blocked", where: { url: LOGIN, title: "Human Verification" } });
    if (!before.ok) expect(before.message).toContain("SKOOL_CLI_HEADLESS=false");

    const after = fakeDriver({ leftLogin: async () => false, page: challenge });
    expect(await performLogin(after.driver, "a@b.test", "x")).toMatchObject({ ok: false, reason: "blocked" });
    expect(after.calls).not.toContain("save");
  });

  it("says the page changed when the login page has no email field", async () => {
    const { driver } = fakeDriver({
      emailFieldVisible: async () => false,
      page: { url: `${LOGIN}?next=/x`, title: "Skool", html: "<div id=app></div>" },
    });
    const result = await performLogin(driver, "a@b.test", "x");
    expect(result).toMatchObject({ ok: false, reason: "page_changed", where: { url: LOGIN, title: "Skool" } });
  });

  it("does not save anything when Skool rejects the sign-in", async () => {
    const { driver, calls } = fakeDriver({ leftLogin: async () => false });
    const result = await performLogin(driver, "a@b.test", "clave-equivocada");
    expect(result).toMatchObject({ ok: false, reason: "rejected" });
    if (!result.ok) {
      expect(result.message).toContain("Check the email and the password");
      expect(result.message).not.toContain("clave-equivocada");
      expect(result.message).not.toContain("a@b.test");
    }
    expect(calls).toEqual(["open", "submit"]);
  });

  it("does not save a sign-in that left no session behind", async () => {
    const { driver, calls } = fakeDriver({ hasSessionCookie: async () => false });
    expect(await performLogin(driver, "a@b.test", "x")).toMatchObject({ ok: false, reason: "no_session" });
    expect(calls).not.toContain("save");
  });

  it("turns a browser error into one line, without the stack or the call log", async () => {
    const boom = new Error(
      "locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('input[name=\"email\"]').first()\n    at PageOps.login (/ruta/page-ops.js:103:5)"
    );
    const typing = await performLogin(fakeDriver({ submit: async () => Promise.reject(boom) }).driver, "a@b.test", "x");
    expect(typing).toMatchObject({ ok: false, reason: "error" });
    if (!typing.ok) {
      expect(typing.message).toContain("locator.fill: Timeout 30000ms exceeded.");
      expect(typing.message).not.toContain("Call log");
      expect(typing.message).not.toContain("page-ops.js");
      expect(typing.message.split("\n")).toHaveLength(1);
    }
    const offline = await performLogin(fakeDriver({ open: async () => Promise.reject(new Error("net::ERR_NAME_NOT_RESOLVED\n    at x")) }).driver, "a@b.test", "x");
    expect(offline).toMatchObject({ ok: false, reason: "network", where: null });
  });

  it("describes where a page is without its query, and with a short title", () => {
    expect(describeWhere({ url: "https://www.skool.com/login?email=a%40b.test#frag", title: "  Skool:\n Log In " })).toEqual({
      url: "https://www.skool.com/login",
      title: "Skool: Log In",
    });
    expect(describeWhere({ url: "about:blank", title: "x".repeat(200) }).title).toHaveLength(80);
    expect(diagnoseMissingForm({ url: LOGIN, title: "Skool", html: "" })).toBe("page_changed");
    expect(diagnoseMissingForm({ url: "https://www.skool.com/", title: "Skool", html: "" })).toBe("already_signed_in");
    expect(diagnoseMissingForm({ url: "https://www.skool.com/", title: "Just a moment...", html: "" })).toBe("blocked");
  });
});
