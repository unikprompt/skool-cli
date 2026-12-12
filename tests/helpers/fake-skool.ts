/**
 * A pretend Skool for tests. It serves real HTML pages carrying a
 * __NEXT_DATA__ payload shaped like the members page, with pagination, a
 * pending-requests tab, and switches to simulate the ways the real site
 * fails (expired session, firewall, outage, redesigned page).
 *
 * Every person here is invented. Field names under `member.metadata`
 * (including `tierName`) are made up for the tests: they are NOT a claim
 * about what Skool really sends.
 */

import { classifyPageResponse, type PageFetch, type RawPageResponse } from "../../src/core/page-fetch.js";

export type RawUser = Record<string, unknown>;

const FIRST = ["Lucía", "Mateo", "Sofía", "Tomás", "Valentina", "Bruno", "Camila", "Diego", "Elena", "Fabián"];
const LAST = ["Arrieta", "Beltrán", "Cifuentes", "Duarte", "Echeverri", "Fonseca", "Galindo", "Herrera"];

/** 32-hex id derived from a number, like Skool's ids look */
export function fakeId(n: number): string {
  return n.toString(16).padStart(32, "0");
}

export function makeUser(n: number, extra: { role?: string; tier?: string; joinedAt?: string } = {}): RawUser {
  const first = FIRST[n % FIRST.length];
  const last = LAST[n % LAST.length];
  const metadata: Record<string, unknown> = { attrSrc: "direct" };
  if (extra.tier) metadata.tierName = extra.tier;
  return {
    id: fakeId(n),
    name: `${first}-${last}-${n}`.toLowerCase().normalize("NFD").replace(/[^a-z0-9-]/g, ""),
    firstName: first,
    lastName: `${last} ${n}`,
    metadata: { bio: "Persona inventada para pruebas", spData: '{"pts":12,"lv":2}', pictureProfile: "" },
    member: {
      role: extra.role ?? "member",
      createdAt: extra.joinedAt ?? `2026-11-${String((n % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
      metadata,
    },
  };
}

export function makePendingUser(n: number, answers?: { question: string; answer: string }[]): RawUser {
  const u = makeUser(n);
  const member = u.member as Record<string, unknown>;
  member.role = "pending";
  member.createdAt = "2026-12-12T09:00:00.000Z";
  if (answers) member.metadata = { survey: JSON.stringify({ survey: answers }) };
  return u;
}

export class FakeSkool {
  members: RawUser[] = [];
  pending: RawUser[] = [];
  pageSize = 30;
  groupName = "Grupo de Prueba";

  /** What the site does to every request */
  mode: "ok" | "logged_out" | "firewall" | "offline" | "no_payload" | "redesigned" | "http_500" = "ok";
  /** Whether api2 /self accepts the session */
  sessionValid: "valid" | "expired" | "unknown" = "valid";
  /** Field that carries the member total; null = the page declares no total */
  totalField: string | null = "totalUsers";
  /** Makes the declared total lie (to simulate a list that cannot be read whole) */
  totalOffset = 0;
  /** Which URL parameter selects the pending tab; null = none works (parameter ignored) */
  pendingParam: "tab" | "t" | null = "tab";
  /** What a page past the end returns */
  pastEnd: "empty" | "repeat" | "404" = "empty";
  /** Fail (HTTP 500) on this page number of the members list */
  failOnPage: number | null = null;
  /** Hiccup: this page of the members list comes back empty this many times, then normal */
  emptyPage: { page: number; times: number } | null = null;
  /** Hiccup: the pending tab answers with an empty list this many times */
  pendingEmptyTimes = 0;
  /** Override the declared total with a fixed number (e.g. a field that is really the page size) */
  totalValue: number | null = null;
  /**
   * As seen on the live site (2026-12-12): the page says how many admins
   * the group has (`totalAdmins`) and leaves them OUT of its member totals,
   * while the list itself carries everybody. null = the page says nothing.
   */
  adminsApart: number | null = null;
  requests: string[] = [];

  private html(nextData: unknown): string {
    return `<!DOCTYPE html><html><head><title>Skool</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
  }

  respond(url: string): RawPageResponse {
    this.requests.push(url);
    const u = new URL(url);
    const group = u.pathname.split("/")[1];

    if (this.mode === "firewall") {
      return { status: 202, html: "", finalUrl: url, wafAction: "challenge" };
    }
    if (this.mode === "http_500") return { status: 500, html: "Internal Server Error", finalUrl: url };
    if (this.mode === "no_payload") {
      return { status: 200, html: "<html><body>Mantenimiento</body></html>", finalUrl: url };
    }
    const currentGroup = { name: group, metadata: { displayName: this.groupName } };
    if (this.mode === "logged_out") {
      // A private group shows its public About page to visitors
      return {
        status: 200,
        finalUrl: `${u.origin}/${group}/about`,
        html: this.html({ page: "/[group]/about", query: { group }, props: { pageProps: { currentGroup } } }),
      };
    }
    if (this.mode === "redesigned") {
      return {
        status: 200,
        finalUrl: url,
        html: this.html({
          page: "/[group]/-/members",
          props: { pageProps: { currentGroup, memberDirectory: { rows: [] } } },
        }),
      };
    }

    const page = Number(u.searchParams.get("p") ?? "1");
    const wantsPending =
      this.pendingParam !== null && u.searchParams.get(this.pendingParam) === "pending";
    const list = wantsPending ? this.pending : this.members;

    if (!wantsPending && this.failOnPage === page) {
      return { status: 500, html: "Internal Server Error", finalUrl: url };
    }

    const pages = Math.max(1, Math.ceil(list.length / this.pageSize));
    let users = list.slice((page - 1) * this.pageSize, page * this.pageSize);
    if (!wantsPending && this.emptyPage && this.emptyPage.page === page && this.emptyPage.times > 0) {
      this.emptyPage.times -= 1;
      users = [];
    }
    if (wantsPending && this.pendingEmptyTimes > 0) {
      this.pendingEmptyTimes -= 1;
      users = [];
    }
    if (page > pages) {
      if (this.pastEnd === "404") return { status: 404, html: "Not Found", finalUrl: url };
      if (this.pastEnd === "repeat") users = list.slice(0, this.pageSize);
    }

    const pageProps: Record<string, unknown> = { users, currentGroup };
    if (this.totalField) {
      pageProps[this.totalField] = this.totalValue ?? this.members.length + this.totalOffset - (this.adminsApart ?? 0);
    }
    if (this.adminsApart !== null) pageProps.totalAdmins = this.adminsApart;
    return {
      status: 200,
      finalUrl: url,
      html: this.html({ page: "/[group]/-/members", query: { group }, props: { pageProps } }),
    };
  }

  fetchPage = async (url: string): Promise<PageFetch> => {
    if (this.mode === "offline") {
      this.requests.push(url);
      return { ok: false, kind: "network", detail: "Network error (ENOTFOUND)" };
    }
    return classifyPageResponse(this.respond(url));
  };

  checkSession = async (): Promise<"valid" | "expired" | "unknown"> => this.sessionValid;

  /** Add n invented members; returns them */
  addMembers(count: number, startAt = this.members.length + 1, extra: Parameters<typeof makeUser>[1] = {}): RawUser[] {
    const added = Array.from({ length: count }, (_, i) => makeUser(startAt + i, extra));
    // Newest first, like a members page
    this.members = [...added.reverse(), ...this.members];
    return added;
  }

  removeMember(id: string): void {
    this.members = this.members.filter((m) => m.id !== id);
  }
}

/** A pretend Telegram that records what it was asked to send. */
export class FakeTelegram {
  sent: string[] = [];
  down = false;
  attempts = 0;
  /** Refuse any message containing this fragment (a message Telegram will never accept) */
  rejectContaining: string | null = null;

  send = async (text: string): Promise<{ success: boolean; message: string; permanent?: boolean }> => {
    this.attempts += 1;
    if (this.down) return { success: false, message: "Telegram error: fetch failed" };
    if (this.rejectContaining && text.includes(this.rejectContaining)) {
      return { success: false, message: "Telegram API error: 400 Bad Request", permanent: true };
    }
    this.sent.push(text);
    return { success: true, message: "ok" };
  };

  /** Messages containing a fragment */
  matching(fragment: string): string[] {
    return this.sent.filter((t) => t.includes(fragment));
  }
}
