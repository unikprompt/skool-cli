/**
 * A pretend Skool community for tests: a feed of posts, post pages with
 * comments and replies, the comments API, notifications, private
 * conversations, and the door through which a comment is published.
 *
 * Every person, post and message here is invented. The shapes follow what
 * skool-cli's parsers expect, which was written from public descriptions
 * of Skool; only part of it has been checked against the live site (see
 * docs/INBOX.md, "Not verified"). `asSeenLive()` switches on the shapes
 * that WERE seen on the live site on 2026-12-12, on an empty community:
 * the author inside the post, a "last changed" time, no comment fields in
 * the feed for a post without comments, and no list of conversations for
 * an account without any.
 */

import { classifyApiResponse, type ApiResult } from "../../src/core/api-fetch.js";
import { classifyPageResponse, type PageFetch, type RawPageResponse } from "../../src/core/page-fetch.js";
import { fakeId } from "./fake-skool.js";

export interface FakePerson {
  id: string;
  handle: string;
  firstName: string;
  lastName: string;
}

const PEOPLE: Array<[string, string]> = [
  ["Renata", "Olmedo"],
  ["Iván", "Paredes"],
  ["Noelia", "Quiroga"],
  ["Samuel", "Robledo"],
  ["Olivia", "Salcedo"],
  ["Gael", "Tejada"],
];

/** An invented person. Number 1 is used as the owner of the account in most tests. */
export function person(n: number): FakePerson {
  const [first, last] = PEOPLE[n % PEOPLE.length];
  return {
    id: fakeId(0xa000 + n),
    handle: `${first}-${last}-${n}`.toLowerCase().normalize("NFD").replace(/[^a-z0-9-]/g, ""),
    firstName: first,
    lastName: `${last} ${n}`,
  };
}

export function fullName(p: FakePerson): string {
  return `${p.firstName} ${p.lastName}`;
}

/** How Skool writes a mention inside a text */
export function mention(p: FakePerson): string {
  return `[@${fullName(p)}](obj://user/${p.id})`;
}

/** A session file whose token says which account it belongs to. The token is a fake, not a credential. */
export function fakeAuthState(owner: FakePerson): Record<string, unknown> {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return {
    cookies: [
      {
        name: "auth_token",
        value: `${b64({ alg: "none" })}.${b64({ user_id: owner.id })}.firma-falsa`,
        domain: ".skool.com",
        path: "/",
        expires: 1900000000,
      },
    ],
    origins: [],
  };
}

export interface FakeComment {
  id: string;
  author: FakePerson;
  text: string;
  at: string;
  replies: FakeComment[];
}

export interface FakePost {
  id: string;
  slug: string;
  title: string;
  text: string;
  author: FakePerson;
  at: string;
  pinned: boolean;
  comments: FakeComment[];
  /** Set by `touch()`: something other than a comment changed the post (an edit, a like) */
  touchedAt?: string;
}

export interface FakeChannel {
  id: string;
  with: FakePerson;
  messages: Array<{ id: string; from: FakePerson; text: string; at: string }>;
}

/** "not_a_member": the session is of an account outside the group, which gets the group's public page */
type SiteMode = "ok" | "logged_out" | "not_a_member" | "firewall" | "offline" | "redesigned" | "http_500";
type ApiMode = "ok" | "expired" | "firewall" | "rate_limited" | "offline" | "garbage" | "http_500";

export class FakeCommunity {
  group = "grupo-de-prueba";
  groupId: string | null = fakeId(0x9001);
  groupName = "Grupo de Prueba";
  owner: FakePerson = person(1);

  posts: FakePost[] = [];
  notifications: Array<Record<string, unknown>> = [];
  channels: FakeChannel[] = [];

  /** What the website does to every page request */
  mode: SiteMode = "ok";
  /** What api2 does to every read */
  apiMode: ApiMode = "ok";
  /** Per-path override: a read whose path contains the key fails this way */
  apiFailOn: Record<string, ApiMode> = {};
  sessionValid: "valid" | "expired" | "unknown" = "valid";

  feedPageSize = 5;
  /** Feed field that carries each post's comment count; null = the feed does not say */
  countField: string | null = "comments";
  /** Feed field that carries each post's last-comment time; null = the feed does not say */
  lastCommentField: string | null = "lastComment";
  /** How many first-level comments the post page itself carries (the newest ones) */
  pageCommentLimit = 10;
  /** How many first-level comments one API answer carries */
  apiBatch = 25;
  /** The API sends each comment with its author's name, not only the id */
  apiUsers = true;

  /** The author comes inside the post (`post.user`), as on the live site, not next to it */
  userInsidePost = false;
  /** The feed leaves the comment fields out of a post without comments, as on the live site */
  feedOmitsZeroComments = false;
  /** Posts carry `updatedAt`; a comment (or `touch`) moves it */
  postsCarryUpdatedAt = false;
  /** The feed shows the comment fields under names this program does not know */
  feedRenamesCommentFields = false;
  /** What the API answers when the account has no private conversations */
  noChannelsAnswer: Record<string, unknown> = { channels: [] };
  /** The members page says the account is an admin (null: the page does not say) */
  isAdmin: boolean | null = null;

  /** Answer like the live site did on 2026-12-12 (see the top of this file) */
  asSeenLive(): this {
    this.userInsidePost = true;
    this.feedOmitsZeroComments = true;
    this.postsCarryUpdatedAt = true;
    this.noChannelsAnswer = {};
    return this;
  }

  /** Something other than a comment changes a post (an edit, a like) */
  touch(post: FakePost, at: string): void {
    post.touchedAt = at;
  }

  /** What happens when a comment is published */
  writeMode: "ok" | "offline" | "refused" | "garbage" | "expired" | "firewall" = "ok";
  /** Every body that was POSTed */
  written: Array<{ path: string; body: Record<string, unknown> }> = [];
  /** Every request, in order */
  requests: Array<{ method: string; url: string }> = [];
  /** Requests in flight at the same time, at most (must stay 1) */
  maxConcurrent = 0;
  private inFlight = 0;

  private seq = 0;
  private nextId(): string {
    this.seq += 1;
    // Distinct first 8 characters, like real ids have
    return (0x51000000 + this.seq).toString(16).padStart(8, "0") + fakeId(this.seq).slice(8);
  }

  // ---------------------------------------------------------------
  // Building the community
  // ---------------------------------------------------------------

  addPost(author: FakePerson, title: string, text: string, at: string, extra: { pinned?: boolean } = {}): FakePost {
    const id = this.nextId();
    const post: FakePost = {
      id,
      slug: `${title.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}-${this.seq}`,
      title,
      text,
      author,
      at,
      pinned: Boolean(extra.pinned),
      comments: [],
    };
    this.posts.push(post);
    return post;
  }

  addComment(post: FakePost, author: FakePerson, text: string, at: string, replyTo?: FakeComment): FakeComment {
    const comment: FakeComment = { id: this.nextId(), author, text, at, replies: [] };
    if (replyTo) replyTo.replies.push(comment);
    else post.comments.push(comment);
    return comment;
  }

  /** Add `count` first-level comments, one minute apart, starting at `from` */
  addComments(post: FakePost, count: number, from: string, author: FakePerson = person(3)): FakeComment[] {
    const start = Date.parse(from);
    return Array.from({ length: count }, (_, i) =>
      this.addComment(post, author, `Comentario inventado número ${i + 1}`, new Date(start + i * 60_000).toISOString())
    );
  }

  removeComment(post: FakePost, comment: FakeComment): void {
    post.comments = post.comments.filter((c) => c !== comment);
    for (const c of post.comments) c.replies = c.replies.filter((r) => r !== comment);
  }

  addNotification(action: string, link: string, at: string): string {
    const id = this.nextId();
    this.notifications.unshift({ id, action, created_at: at, metadata: { data: JSON.stringify({ link_as: link }) } });
    return id;
  }

  channelWith(other: FakePerson): FakeChannel {
    let ch = this.channels.find((c) => c.with.id === other.id);
    if (!ch) {
      ch = { id: this.nextId(), with: other, messages: [] };
      this.channels.push(ch);
    }
    return ch;
  }

  addMessage(other: FakePerson, from: FakePerson, text: string, at: string): string {
    const ch = this.channelWith(other);
    const id = this.nextId();
    ch.messages.push({ id, from, text, at });
    return id;
  }

  /** Link to a comment as a notification carries it */
  commentLink(post: FakePost, comment: FakeComment): string {
    return `/${this.group}/${post.slug}?p=${comment.id.slice(0, 8)}`;
  }

  private count(post: FakePost): number {
    return post.comments.reduce((n, c) => n + 1 + c.replies.length, 0);
  }

  private lastComment(post: FakePost): string | null {
    let last: string | null = null;
    for (const c of post.comments) for (const x of [c, ...c.replies]) if (last === null || x.at > last) last = x.at;
    return last;
  }

  /** Pinned first, then by latest activity, like the community page */
  private feedOrder(): FakePost[] {
    const activity = (p: FakePost) => this.lastComment(p) ?? p.at;
    return [...this.posts].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return activity(a) < activity(b) ? 1 : -1;
    });
  }

  // ---------------------------------------------------------------
  // What the website sends (camelCase)
  // ---------------------------------------------------------------

  private pageUser(p: FakePerson): Record<string, unknown> {
    return { id: p.id, name: p.handle, firstName: p.firstName, lastName: p.lastName };
  }

  private pagePost(post: FakePost, where: "feed" | "page" = "page"): Record<string, unknown> {
    const metadata: Record<string, unknown> = { title: post.title, content: post.text, pinned: post.pinned ? 1 : 0 };
    const count = this.count(post);
    const last = this.lastComment(post);
    const inFeed = where === "feed";
    const silent = inFeed && this.feedOmitsZeroComments && count === 0;
    const rename = inFeed && this.feedRenamesCommentFields;
    if (this.countField && !silent) metadata[rename ? "numReplies" : this.countField] = count;
    if (this.lastCommentField && last && !silent) metadata[rename ? "latestReply" : this.lastCommentField] = last;
    const out: Record<string, unknown> = { id: post.id, name: post.slug, userId: post.author.id, createdAt: post.at, metadata };
    if (this.postsCarryUpdatedAt) {
      out.updatedAt = [post.at, last ?? "", post.touchedAt ?? ""].sort().pop();
      out.noComment = false;
    }
    if (this.userInsidePost) out.user = this.pageUser(post.author);
    return out;
  }

  /** A post as a node of the page's tree: the author next to the post, or inside it */
  private postNode(post: FakePost, where: "feed" | "page"): Record<string, unknown> {
    const node: Record<string, unknown> = { post: this.pagePost(post, where) };
    if (!this.userInsidePost) node.user = this.pageUser(post.author);
    return node;
  }

  private pageComment(post: FakePost, c: FakeComment, parentId: string): Record<string, unknown> {
    return {
      post: { id: c.id, userId: c.author.id, rootId: post.id, parentId, createdAt: c.at, metadata: { content: c.text } },
      user: this.pageUser(c.author),
      children: c.replies.map((r) => this.pageComment(post, r, c.id)),
    };
  }

  private html(nextData: unknown): string {
    return `<!DOCTYPE html><html><head><title>Skool</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
  }

  respondPage(url: string): RawPageResponse {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    const group = parts[0];

    if (this.mode === "firewall") return { status: 202, html: "", finalUrl: url, wafAction: "challenge" };
    if (this.mode === "http_500") return { status: 500, html: "Internal Server Error", finalUrl: url };
    const currentGroup: Record<string, unknown> = { name: group, metadata: { displayName: this.groupName } };
    if (this.groupId) currentGroup.id = this.groupId;
    if (this.mode === "logged_out" || this.mode === "not_a_member") {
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
        html: this.html({ page: "/[group]", props: { pageProps: { currentGroup, timeline: { entries: [] } } } }),
      };
    }
    if (group !== this.group) return { status: 404, html: "Not Found", finalUrl: url };

    if (parts.length === 1) {
      const page = Number(u.searchParams.get("p") ?? "1");
      const list = this.feedOrder().slice((page - 1) * this.feedPageSize, page * this.feedPageSize);
      return {
        status: 200,
        finalUrl: url,
        html: this.html({
          page: "/[group]",
          query: { group },
          props: {
            pageProps: {
              currentGroup,
              ...(this.isAdmin === null ? {} : { isAdmin: this.isAdmin }),
              postTrees: list.map((p) => this.postNode(p, "feed")),
            },
          },
        }),
      };
    }

    const post = this.posts.find((p) => p.slug === parts[1]);
    if (!post) return { status: 404, html: "Not Found", finalUrl: url };
    const newest = post.comments.slice(-this.pageCommentLimit);
    return {
      status: 200,
      finalUrl: url,
      html: this.html({
        page: "/[group]/[p]",
        query: { group, p: post.slug },
        props: {
          pageProps: {
            currentGroup,
            postTree: {
              ...this.postNode(post, "page"),
              children: newest.map((c) => this.pageComment(post, c, post.id)),
            },
          },
        },
      }),
    };
  }

  // ---------------------------------------------------------------
  // What the API sends (snake_case, times as nanoseconds)
  // ---------------------------------------------------------------

  private nanos(iso: string): number {
    return Date.parse(iso) * 1e6;
  }

  private apiUser(p: FakePerson): Record<string, unknown> {
    return { id: p.id, name: p.handle, first_name: p.firstName, last_name: p.lastName };
  }

  private apiComment(post: FakePost, c: FakeComment, parentId: string): Record<string, unknown> {
    return {
      post: {
        id: c.id,
        user_id: c.author.id,
        root_id: post.id,
        parent_id: parentId,
        created_at: this.nanos(c.at),
        metadata: { content: c.text },
      },
      ...(this.apiUsers ? { user: this.apiUser(c.author) } : {}),
      children: c.replies.map((r) => this.apiComment(post, r, c.id)),
    };
  }

  private fail(mode: ApiMode): { status: number; text: string; wafAction?: string | null } {
    if (mode === "expired") return { status: 401, text: '{"error":"unauthorized"}' };
    if (mode === "firewall") return { status: 202, text: "", wafAction: "challenge" };
    if (mode === "rate_limited") return { status: 429, text: '{"error":"too many requests"}' };
    if (mode === "http_500") return { status: 500, text: "Internal Server Error" };
    return { status: 200, text: "<html>no es JSON</html>" };
  }

  respondApi(method: string, path: string, body?: Record<string, unknown>): { status: number; text: string; wafAction?: string | null } {
    const u = new URL(path, "https://api2.skool.com");
    const ok = (data: unknown) => ({ status: 200, text: JSON.stringify(data) });

    if (method === "POST") {
      if (u.pathname !== "/posts") return { status: 404, text: "{}" };
      if (this.writeMode === "refused") return { status: 403, text: '{"error":"forbidden"}' };
      if (this.writeMode === "expired") return this.fail("expired");
      if (this.writeMode === "firewall") return this.fail("firewall");
      this.written.push({ path, body: body ?? {} });
      if (this.writeMode === "garbage") return this.fail("garbage");
      // The comment really appears in the community
      const b = body ?? {};
      const post = this.posts.find((p) => p.id === b.root_id);
      const text = String((b.metadata as Record<string, unknown> | undefined)?.content ?? "");
      let id = this.nextId();
      if (post) {
        const parent = post.comments.find((c) => c.id === b.parent_id);
        id = this.addComment(post, this.owner, text, new Date().toISOString(), parent).id;
      }
      return ok({ id, post_type: "comment", root_id: b.root_id, parent_id: b.parent_id });
    }

    const override = Object.entries(this.apiFailOn).find(([key]) => path.includes(key));
    const mode = override ? override[1] : this.apiMode;
    if (mode !== "ok") return this.fail(mode);

    if (u.pathname === "/self") {
      return this.sessionValid === "expired" ? this.fail("expired") : ok({ id: this.owner.id, name: this.owner.handle });
    }
    if (u.pathname === "/self/notifications") return ok({ messages: this.notifications.slice(0, 30) });
    if (u.pathname === "/self/chat-channels") {
      const channels = this.channels
        .filter((c) => c.messages.length > 0)
        .map((c) => ({
          id: c.id,
          last_message_at: this.nanos(c.messages[c.messages.length - 1].at),
          user: this.apiUser(c.with),
          metadata: { num_unread: 0 },
        }))
        .sort((a, b) => b.last_message_at - a.last_message_at);
      return ok(channels.length === 0 ? this.noChannelsAnswer : { channels });
    }
    let m = u.pathname.match(/^\/channels\/([a-f0-9]+)\/messages$/);
    if (m) {
      const ch = this.channels.find((c) => c.id === m?.[1]);
      if (!ch) return { status: 404, text: "{}" };
      const after = u.searchParams.get("after") ?? "";
      const limit = Number(u.searchParams.get("limit") ?? "30");
      const list = ch.messages.filter((x) => x.id > after).slice(0, limit);
      return ok({
        messages: list.map((x) => ({ id: x.id, created_at: this.nanos(x.at), metadata: { src: x.from.id, content: x.text } })),
      });
    }
    m = u.pathname.match(/^\/posts\/([a-f0-9]+)\/comments$/);
    if (m) {
      const post = this.posts.find((p) => p.id === m?.[1]);
      if (!post || u.searchParams.get("group-id") !== this.groupId) return { status: 404, text: "{}" };
      const all = post.comments;
      let batch: FakeComment[];
      const after = u.searchParams.get("created-gt");
      if (after) batch = all.filter((c) => this.nanos(c.at) > Number(after)).slice(0, this.apiBatch);
      else if (u.searchParams.get("tail") === "true") batch = all.slice(0, this.apiBatch);
      else batch = all.slice(-this.apiBatch);
      const last = batch.length > 0 ? String(this.nanos(batch[batch.length - 1].at)) : "";
      return ok({ post_tree: { children: batch.map((c) => this.apiComment(post, c, post.id)) }, last });
    }
    return { status: 404, text: "{}" };
  }

  // ---------------------------------------------------------------
  // Doors for the code under test
  // ---------------------------------------------------------------

  private async tracked<T>(method: string, url: string, fn: () => T): Promise<T> {
    this.requests.push({ method, url });
    this.inFlight += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.inFlight);
    // Give a second request the chance to overlap, if the code ever sent two at once
    await new Promise((r) => setImmediate(r));
    try {
      return fn();
    } finally {
      this.inFlight -= 1;
    }
  }

  fetchPage = (url: string): Promise<PageFetch> =>
    this.tracked("GET", url, () =>
      this.mode === "offline"
        ? ({ ok: false, kind: "network", detail: "Network error (ENOTFOUND)" } as PageFetch)
        : classifyPageResponse(this.respondPage(url))
    );

  apiGet = (path: string): Promise<ApiResult> =>
    this.tracked("GET", `https://api2.skool.com${path}`, () =>
      this.apiMode === "offline"
        ? ({ ok: false, kind: "network", detail: "Network error (ENOTFOUND)" } as ApiResult)
        : classifyApiResponse(this.respondApi("GET", path))
    );

  apiPost = (path: string, body: Record<string, unknown>): Promise<ApiResult> =>
    this.tracked("POST", `https://api2.skool.com${path}`, () => {
      if (this.writeMode === "offline") {
        // The request left and the connection died: it may have arrived
        this.written.push({ path, body });
        return { ok: false, kind: "network", detail: "Network error (ECONNRESET)" } as ApiResult;
      }
      return classifyApiResponse(this.respondApi("POST", path, body));
    });

  checkSession = async (): Promise<"valid" | "expired" | "unknown"> => this.sessionValid;

  /** For tests that replace the global `fetch`: answers any Skool URL like the site would */
  http(url: string, init?: RequestInit): Response {
    const method = init?.method ?? "GET";
    this.requests.push({ method, url });
    const u = new URL(url);
    if (u.host === "www.skool.com") {
      if (method !== "GET") throw new Error(`write attempted on the website: ${method} ${url}`);
      const r = this.respondPage(url);
      return new Response(r.html, { status: r.status, headers: r.wafAction ? { "x-amzn-waf-action": r.wafAction } : {} });
    }
    if (u.host === "api2.skool.com") {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      const r = this.respondApi(method, `${u.pathname}${u.search}`, body);
      return new Response(r.text, { status: r.status, headers: r.wafAction ? { "x-amzn-waf-action": r.wafAction } : {} });
    }
    throw new Error(`unexpected host: ${u.host}`);
  }

  /** Requests that were not plain reads */
  writes(): Array<{ method: string; url: string }> {
    return this.requests.filter((r) => r.method !== "GET");
  }
}
