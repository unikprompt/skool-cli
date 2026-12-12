/**
 * Signing in to Skool, step by step, with a clear answer when it does not
 * work instead of a browser timeout.
 *
 * `performLogin` holds the decisions and knows nothing about the browser:
 * it talks to a small `LoginDriver`. `playwrightLoginDriver` is the real
 * one. Nothing here reads or prints a cookie value or the password.
 */

import type { BrowserContext, Page } from "playwright";

export type LoginFailure =
  /** Skool did not show the login form and went somewhere else: this browser already counts as signed in */
  | "already_signed_in"
  /** A firewall or verification page stood in the way */
  | "blocked"
  /** The login page loaded but has no email field: Skool changed it */
  | "page_changed"
  /** The form was sent and Skool stayed on the login page */
  | "rejected"
  /** Skool moved on but left no session behind */
  | "no_session"
  /** The page could not be opened */
  | "network"
  | "error";

/** Where the browser ended up: address without query, and the page title. Never page content. */
export interface PageWhere {
  url: string;
  title: string;
}

export type LoginResult =
  | { ok: true }
  | { ok: false; reason: LoginFailure; message: string; where: PageWhere | null };

export interface LoginDriver {
  /** Open the login page */
  open(): Promise<void>;
  /** Whether the email field showed up within the time given */
  emailFieldVisible(timeoutMs: number): Promise<boolean>;
  /** Fill the form and send it */
  submit(email: string, password: string): Promise<void>;
  /** Whether the browser left the login page within the time given */
  leftLogin(timeoutMs: number): Promise<boolean>;
  /** Address, title and HTML of the current page (the HTML is only searched for firewall marks) */
  state(): Promise<{ url: string; title: string; html: string }>;
  /** Whether the browser now holds a Skool session cookie (its presence only) */
  hasSessionCookie(): Promise<boolean>;
  /** Save the new session, replacing the previous one */
  save(): Promise<void>;
}

const FIREWALL_HTML = /awsWafCookieDomainList|challenge\.js|captcha\.js|gokuProps|cf-challenge|g-recaptcha|hcaptcha/i;
const FIREWALL_TITLE = /human verification|verify you are human|just a moment|attention required|access denied|captcha|robot/i;

/** Address without query or fragment (they can carry tokens or an email), and a short title */
export function describeWhere(state: { url: string; title: string }): PageWhere {
  let url = state.url;
  try {
    const u = new URL(state.url);
    url = `${u.origin}${u.pathname}`;
  } catch {
    url = state.url.split(/[?#]/)[0];
  }
  const title = state.title.replace(/\s+/g, " ").trim();
  return { url, title: Array.from(title).length > 80 ? `${Array.from(title).slice(0, 79).join("")}…` : title };
}

function onLoginPage(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/+$/, "").endsWith("/login");
  } catch {
    return url.includes("/login");
  }
}

function looksLikeFirewall(state: { title: string; html: string }): boolean {
  return FIREWALL_HTML.test(state.html) || FIREWALL_TITLE.test(state.title);
}

/** Why the login form is not there */
export function diagnoseMissingForm(state: { url: string; title: string; html: string }): LoginFailure {
  if (looksLikeFirewall(state)) return "blocked";
  if (!onLoginPage(state.url)) return "already_signed_in";
  return "page_changed";
}

const EXPLAIN: Record<LoginFailure, string> = {
  already_signed_in:
    "Skool did not show the login form and went to another page, as it does for a browser that is already signed in.",
  blocked:
    "A firewall or verification page stood in the way. Try again in a few minutes, or with a visible browser: SKOOL_CLI_HEADLESS=false skool login",
  page_changed: "The login page loaded but has no email field. Skool may have changed it.",
  rejected:
    "Skool did not accept the sign-in and stayed on the login page. Check the email and the password; if Skool asks for a verification step, sign in with a visible browser: SKOOL_CLI_HEADLESS=false skool login",
  no_session: "Skool left the login page but did not open a session.",
  network: "The login page could not be opened.",
  error: "The browser failed while signing in.",
};

function fail(reason: LoginFailure, where: PageWhere | null, extra = ""): LoginResult {
  const place = where ? ` The page ended at ${where.url}${where.title ? ` (title: "${where.title}")` : ""}.` : "";
  return {
    ok: false,
    reason,
    where,
    message: `${EXPLAIN[reason]}${extra ? ` ${extra}` : ""}${place} The saved session was not changed.`,
  };
}

/** First line of an error, without the stack or the browser's call log */
function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0].trim();
}

export interface LoginTimeouts {
  /** How long to wait for the email field (ms) */
  form?: number;
  /** How long to wait for Skool to accept the sign-in (ms) */
  accept?: number;
}

/**
 * Sign in. The session is saved only at the very end, when Skool accepted
 * the sign-in and a session cookie exists; on any failure nothing is saved.
 * Never throws.
 */
export async function performLogin(
  driver: LoginDriver,
  email: string,
  password: string,
  timeouts: LoginTimeouts = {}
): Promise<LoginResult> {
  const where = async (): Promise<{ url: string; title: string; html: string } | null> => {
    try {
      return await driver.state();
    } catch {
      return null;
    }
  };

  try {
    await driver.open();
  } catch (error) {
    return fail("network", null, `(${firstLine(error)})`);
  }

  try {
    if (!(await driver.emailFieldVisible(timeouts.form ?? 15_000))) {
      const state = await where();
      return state ? fail(diagnoseMissingForm(state), describeWhere(state)) : fail("page_changed", null);
    }

    await driver.submit(email, password);

    if (!(await driver.leftLogin(timeouts.accept ?? 30_000))) {
      const state = await where();
      if (!state) return fail("rejected", null);
      return fail(looksLikeFirewall(state) ? "blocked" : "rejected", describeWhere(state));
    }

    if (!(await driver.hasSessionCookie())) {
      const state = await where();
      return fail("no_session", state ? describeWhere(state) : null);
    }

    await driver.save();
    return { ok: true };
  } catch (error) {
    const state = await where();
    return fail("error", state ? describeWhere(state) : null, `(${firstLine(error)})`);
  }
}

const EMAIL_FIELD = 'input[name="email"], input[type="email"]';
const PASSWORD_FIELD = 'input[name="password"], input[type="password"]';
const SUBMIT = 'button[type="submit"]';

/** The real driver: a Playwright page on Skool's login page. */
export function playwrightLoginDriver(
  page: Page,
  context: BrowserContext,
  options: { loginUrl: string; save: () => Promise<void>; settleMs?: number }
): LoginDriver {
  return {
    async open() {
      await page.goto(options.loginUrl, { waitUntil: "domcontentloaded" });
    },
    async emailFieldVisible(timeoutMs) {
      try {
        await page.locator(EMAIL_FIELD).first().waitFor({ state: "visible", timeout: timeoutMs });
        return true;
      } catch {
        return false;
      }
    },
    async submit(email, password) {
      await page.locator(EMAIL_FIELD).first().fill(email);
      await page.locator(PASSWORD_FIELD).first().fill(password);
      await page.locator(SUBMIT).first().click();
    },
    async leftLogin(timeoutMs) {
      try {
        await page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: timeoutMs });
        // Let Skool finish setting its cookies
        await page.waitForTimeout(options.settleMs ?? 3000);
        return true;
      } catch {
        return false;
      }
    },
    async state() {
      return { url: page.url(), title: await page.title(), html: await page.content() };
    },
    async hasSessionCookie() {
      return (await context.cookies()).some((c) => c.name === "auth_token" && c.value !== "");
    },
    save: options.save,
  };
}
