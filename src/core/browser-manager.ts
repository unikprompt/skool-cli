import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, HEADLESS, DEFAULT_TIMEOUT } from "./config.js";
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  writePrivateFile,
} from "./file-security.js";

/** Path to saved auth state (cookies + localStorage) */
const AUTH_STATE_PATH = join(DATA_DIR, "auth-state.json");

/**
 * Manages Playwright browser lifecycle for skool-cli.
 *
 * Uses explicit cookie save/load (like playwright-cli state-save/load)
 * because launchPersistentContext doesn't reliably persist across
 * separate CLI invocations.
 */
export class BrowserManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private closing = false;
  private handlersRegistered = false;
  /** Next browser starts without the saved session (used to sign in from scratch) */
  private clean = false;

  /** Get (or create) the reusable page */
  async getPage(): Promise<Page> {
    if (this.closing) {
      throw new Error("Browser is shutting down");
    }

    if (this.page && !this.page.isClosed()) {
      return this.page;
    }

    // Ensure data dir exists
    ensurePrivateDirectory(DATA_DIR);

    if (!this.browser) {
      this.browser = await chromium.launch({
        headless: HEADLESS,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--no-sandbox",
        ],
      });

      // Create context with saved auth state if available
      const contextOptions: Parameters<Browser["newContext"]>[0] = {
        viewport: { width: 1280, height: 800 },
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      };

      if (!this.clean && existsSync(AUTH_STATE_PATH)) {
        ensurePrivateFile(AUTH_STATE_PATH);
        contextOptions.storageState = AUTH_STATE_PATH;
      }

      this.context = await this.browser.newContext(contextOptions);

      // Register cleanup handlers once per manager, even if the browser is
      // relaunched many times (the watcher closes it after every pass)
      if (!this.handlersRegistered) {
        this.handlersRegistered = true;
        const cleanup = () => void this.close();
        process.on("SIGTERM", cleanup);
        process.on("SIGINT", cleanup);
        process.on("exit", cleanup);
      }
    }

    if (!this.context) {
      throw new Error("Browser context not initialized");
    }

    // Reuse existing pages or create new one
    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();
    this.page.setDefaultTimeout(DEFAULT_TIMEOUT);

    return this.page;
  }

  /**
   * Close the browser so the next one starts over: `clean: true` without
   * the saved session (to sign in from scratch), `clean: false` with it.
   */
  async restart(options: { clean: boolean }): Promise<void> {
    await this.close();
    this.clean = options.clean;
  }

  /** The current browser context, once a page has been opened */
  getContext(): BrowserContext | null {
    return this.context;
  }

  /**
   * Save current auth state (cookies + localStorage) to disk. The file is
   * written whole under another name and then swapped in, so a failure
   * half-way never leaves a damaged or empty session behind.
   */
  async saveAuthState(): Promise<void> {
    if (!this.context) return;

    // Written whole under another name, private from the first byte, then swapped in
    const state = await this.context.storageState();
    const tmp = `${AUTH_STATE_PATH}.${process.pid}.tmp`;
    writePrivateFile(tmp, JSON.stringify(state));
    renameSync(tmp, AUTH_STATE_PATH);
    ensurePrivateFile(AUTH_STATE_PATH);
    // What is on disk is this browser's session now
    this.clean = false;
  }

  /** Check if saved auth state exists on disk */
  hasAuthState(): boolean {
    return existsSync(AUTH_STATE_PATH);
  }

  /** Check if a browser context is currently active */
  isActive(): boolean {
    return this.browser !== null && !this.closing;
  }

  /** Close browser and cleanup */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;

    try {
      if (this.context) {
        await this.context.close();
      }
      if (this.browser) {
        await this.browser.close();
      }
    } catch {
      // Ignore errors during shutdown
    } finally {
      this.browser = null;
      this.context = null;
      this.page = null;
      this.closing = false;
    }
  }
}
