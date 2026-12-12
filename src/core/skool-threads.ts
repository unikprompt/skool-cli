/**
 * Parsers for Skool's community feed, a single post page and the comment
 * tree. Pure functions: no network, no disk.
 *
 * In Skool a comment is a post with a root (the publication) and a parent
 * (the publication, or the comment it answers). There are two levels:
 * comments, and replies to a comment.
 *
 * Field names differ between the page payload (camelCase) and the API
 * (snake_case), and were written without access to the live site, so every
 * lookup accepts both spellings. See docs/INBOX.md, "Not verified".
 */

import { SKOOL_BASE_URL } from "./config.js";

export interface Person {
  id: string;
  /** Display name ("Ana Example") */
  name: string;
  /** Skool handle, as in the profile URL ("ana-example-1234") */
  handle: string;
}

export interface ThreadPost {
  id: string;
  /** Last part of the post URL */
  slug: string;
  title: string;
  text: string;
  author: Person;
  createdAt: string | null;
  /** Comments Skool says the post has (null if the page does not say) */
  commentCount: number | null;
  /** When the last comment was made (null if the page does not say) */
  lastCommentAt: string | null;
  /** When Skool last changed the post record (null if the page does not say) */
  updatedAt: string | null;
  pinned: boolean;
  url: string;
}

export interface ThreadComment {
  id: string;
  postId: string;
  /** What this answers: the post id for a comment, a comment id for a reply */
  parentId: string;
  /** The first-level comment this belongs to (its own id for a first-level comment) */
  topLevelId: string;
  /** 1 = comment on the post, 2 = reply to a comment */
  depth: 1 | 2;
  author: Person;
  text: string;
  /** Users mentioned in the text */
  mentions: { id: string; name: string }[];
  createdAt: string | null;
  url: string;
}

export interface Thread {
  post: ThreadPost;
  /** First-level comments oldest first, each followed by its replies oldest first */
  comments: ThreadComment[];
}

// ------------------------------------------------------------------
// Small tolerant readers
// ------------------------------------------------------------------

type Rec = Record<string, unknown>;

export function rec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** First present value among several spellings of a field */
function pick(obj: Rec, ...keys: string[]): unknown {
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/**
 * A point in time as ISO text. Accepts ISO strings and epoch numbers in
 * seconds, milliseconds, microseconds or nanoseconds.
 */
export function toIso(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") {
    if (/^\d+$/.test(value.trim())) return toIso(Number(value));
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    let ms = value;
    if (value > 1e17) ms = value / 1e6;
    else if (value > 1e14) ms = value / 1e3;
    else if (value < 1e11) ms = value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function truthy(value: unknown): boolean {
  return value !== undefined && value !== false && value !== 0 && value !== "0" && value !== "false";
}

function count(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

// ------------------------------------------------------------------
// People, mentions, links
// ------------------------------------------------------------------

export function parsePerson(user: unknown, fallbackId = ""): Person {
  const u = rec(user);
  const meta = rec(u.metadata);
  const first = str(pick(u, "firstName", "first_name"));
  const last = str(pick(u, "lastName", "last_name"));
  const handle = str(u.name);
  const name =
    `${first} ${last}`.trim() || str(pick(meta, "displayName", "display_name")) || handle || "";
  return { id: str(u.id) || fallbackId, name, handle };
}

const MENTION_RE = /\[@([^\]]+)\]\(obj:\/\/user\/([a-f0-9]{32})\)/g;

/** Users mentioned in a text. Skool writes a mention as `[@Name](obj://user/<id>)`. */
export function extractMentions(text: string): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    if (!out.some((x) => x.id === m[2])) out.push({ id: m[2], name: m[1] });
  }
  return out;
}

/** The text as a person reads it: mentions shown as @Name */
export function readableText(text: string): string {
  return text.replace(MENTION_RE, "@$1");
}

/** How Skool writes a mention of somebody inside a text */
export function mentionSyntax(person: Pick<Person, "id" | "name">): string {
  return `[@${person.name.replace(/[[\]]/g, "")}](obj://user/${person.id})`;
}

export function postUrl(group: string, slug: string): string {
  return `${SKOOL_BASE_URL}/${group}/${slug}`;
}

/** Link that opens the post at one comment (Skool uses the first 8 characters of its id) */
export function commentUrl(group: string, slug: string, commentId: string): string {
  return `${postUrl(group, slug)}?p=${commentId.slice(0, 8)}`;
}

/**
 * What a user typed to point at a post: a full URL, the slug, or the
 * 32-character id. Also returns the comment marker (`?p=`) of a link.
 */
export function parsePostRef(ref: string): { slug?: string; id?: string; group?: string; commentPrefix?: string } {
  const text = ref.trim();
  if (/^[a-f0-9]{32}$/.test(text)) return { id: text };
  if (/^https?:\/\//i.test(text) || text.startsWith("/")) {
    try {
      const u = new URL(text, SKOOL_BASE_URL);
      const parts = u.pathname.split("/").filter(Boolean);
      const p = u.searchParams.get("p") ?? undefined;
      if (parts.length >= 2) return { group: parts[0], slug: parts[1], commentPrefix: p };
      return {};
    } catch {
      return {};
    }
  }
  return text ? { slug: text.replace(/\?.*$/, "") } : {};
}

// ------------------------------------------------------------------
// Posts and comment trees
// ------------------------------------------------------------------

/** A node of Skool's post tree: `{ post, user?, children? }` (or the post itself) */
function nodeParts(node: unknown): { post: Rec; user: Rec; children: unknown[] } {
  const n = rec(node);
  const post = n.post && typeof n.post === "object" ? rec(n.post) : n;
  const user = rec(pick(n, "user") ?? pick(post, "user"));
  const children = Array.isArray(n.children) ? n.children : Array.isArray(post.children) ? post.children : [];
  return { post, user, children };
}

function authorOf(post: Rec, user: Rec): Person {
  return parsePerson(user, str(pick(post, "userId", "user_id")));
}

/**
 * Where the number of comments and the time of the last one may be, in a
 * post's metadata. Seen on the real site: a post WITHOUT comments carries
 * neither in the feed (that is zero comments, not a changed page). Which
 * of these names Skool uses when there are comments is still to be
 * confirmed; `inbox-doctor` prints the one it finds.
 */
export const COMMENT_COUNT_KEYS = ["comments", "numComments", "num_comments", "commentCount", "comment_count"];
export const LAST_COMMENT_KEYS = ["lastComment", "last_comment", "lastCommentAt", "last_comment_at"];

/** Which metadata fields of a post node carry the comment count and the last-comment time (names only) */
export function commentFieldNames(node: unknown): { count: string | null; last: string | null } {
  const meta = rec(nodeParts(node).post.metadata);
  const present = (keys: string[]) => keys.find((k) => pick(meta, k) !== undefined) ?? null;
  return { count: present(COMMENT_COUNT_KEYS), last: present(LAST_COMMENT_KEYS) };
}

export function parsePostNode(node: unknown, group: string): ThreadPost | null {
  const { post, user } = nodeParts(node);
  const id = str(post.id);
  if (!id) return null;
  const meta = rec(post.metadata);
  const slug = str(post.name);
  return {
    id,
    slug,
    title: str(meta.title),
    text: str(meta.content),
    author: authorOf(post, user),
    createdAt: toIso(pick(post, "createdAt", "created_at")),
    commentCount: count(pick(meta, ...COMMENT_COUNT_KEYS)),
    lastCommentAt: toIso(pick(meta, ...LAST_COMMENT_KEYS)),
    updatedAt: toIso(pick(post, "updatedAt", "updated_at")),
    pinned: truthy(pick(meta, "pinned", "isPinned", "is_pinned")),
    url: slug ? postUrl(group, slug) : "",
  };
}

function byTime(a: { createdAt: string | null }, b: { createdAt: string | null }): number {
  if (a.createdAt === b.createdAt) return 0;
  if (a.createdAt === null) return 1;
  if (b.createdAt === null) return -1;
  return a.createdAt < b.createdAt ? -1 : 1;
}

/** Put comments in reading order: first-level oldest first, each followed by its replies. */
export function orderComments(comments: ThreadComment[]): ThreadComment[] {
  const unique = new Map<string, ThreadComment>();
  for (const c of comments) if (!unique.has(c.id)) unique.set(c.id, c);
  const all = [...unique.values()];
  const tops = all.filter((c) => c.depth === 1).sort(byTime);
  const topIds = new Set(tops.map((c) => c.id));
  const out: ThreadComment[] = [];
  for (const top of tops) {
    out.push(top);
    out.push(...all.filter((c) => c.depth === 2 && c.topLevelId === top.id).sort(byTime));
  }
  // Replies whose first-level comment was not read (a partial read): keep them, at the end
  out.push(...all.filter((c) => c.depth === 2 && !topIds.has(c.topLevelId)).sort(byTime));
  return out;
}

/** Flatten the children of a post (comments, each with its replies) into reading order. */
export function flattenComments(children: unknown[], post: Pick<ThreadPost, "id" | "slug">, group: string): ThreadComment[] {
  const out: ThreadComment[] = [];
  const make = (node: unknown, topLevelId: string | null): ThreadComment | null => {
    const { post: c, user } = nodeParts(node);
    const id = str(c.id);
    if (!id) return null;
    const text = str(rec(c.metadata).content);
    const top = topLevelId ?? id;
    return {
      id,
      postId: post.id,
      parentId: topLevelId === null ? post.id : str(pick(c, "parentId", "parent_id")) || top,
      topLevelId: top,
      depth: topLevelId === null ? 1 : 2,
      author: authorOf(c, user),
      text,
      mentions: extractMentions(text),
      createdAt: toIso(pick(c, "createdAt", "created_at")),
      url: post.slug ? commentUrl(group, post.slug, id) : "",
    };
  };
  const walkReplies = (nodes: unknown[], topLevelId: string) => {
    for (const node of nodes) {
      const reply = make(node, topLevelId);
      if (!reply) continue;
      out.push(reply);
      // Skool shows two levels; anything deeper belongs to the same first-level comment
      walkReplies(nodeParts(node).children, topLevelId);
    }
  };
  for (const node of children) {
    const top = make(node, null);
    if (!top) continue;
    out.push(top);
    walkReplies(nodeParts(node).children, top.id);
  }
  return orderComments(out);
}

// ------------------------------------------------------------------
// Pages
// ------------------------------------------------------------------

function pageParts(nextData: unknown): { route: string; pageProps: Rec; groupId: string | null; groupName: string | null } {
  const root = rec(nextData);
  const pageProps = rec(rec(root.props).pageProps);
  const group = rec(pageProps.currentGroup);
  const meta = rec(group.metadata);
  return {
    route: str(root.page),
    pageProps,
    groupId: str(group.id) || null,
    groupName: str(pick(meta, "displayName", "display_name")) || null,
  };
}

function looksLike(route: string): "login" | "about" | "other" {
  return /login|signup/i.test(route) ? "login" : /about/i.test(route) ? "about" : "other";
}

export type ParsedFeed =
  | { kind: "feed"; route: string; groupId: string | null; groupName: string | null; posts: ThreadPost[] }
  | { kind: "not_feed"; route: string; looksLike: "login" | "about" | "other" };

/** The community page: its list of posts, in the order Skool shows them. */
export function parseFeedPage(nextData: unknown, group: string): ParsedFeed {
  const { route, pageProps, groupId, groupName } = pageParts(nextData);
  const trees = pageProps.postTrees;
  if (!Array.isArray(trees)) return { kind: "not_feed", route, looksLike: looksLike(route) };
  const posts = trees.map((t) => parsePostNode(t, group)).filter((p): p is ThreadPost => p !== null);
  return { kind: "feed", route, groupId, groupName, posts };
}

export type ParsedPostPage =
  | { kind: "post"; route: string; groupId: string | null; groupName: string | null; post: ThreadPost; comments: ThreadComment[] }
  | { kind: "not_post"; route: string; looksLike: "login" | "about" | "other" };

/** The page of one post: the post and the comments the page carries. */
export function parsePostPage(nextData: unknown, group: string): ParsedPostPage {
  const { route, pageProps, groupId, groupName } = pageParts(nextData);
  const tree = pageProps.postTree ?? pageProps.post_tree;
  const post = tree && typeof tree === "object" ? parsePostNode(tree, group) : null;
  if (!post) return { kind: "not_post", route, looksLike: looksLike(route) };
  return { kind: "post", route, groupId, groupName, post, comments: flattenComments(nodeParts(tree).children, post, group) };
}

/**
 * The API's answer for the comments of a post: `{ post_tree: { post?, children } }`.
 * Returns null when the answer has no comment tree. `last` is the cursor
 * Skool echoes back for the next batch, when it sends one.
 */
export function parseCommentsResponse(
  data: Record<string, unknown>,
  post: Pick<ThreadPost, "id" | "slug">,
  group: string
): { comments: ThreadComment[]; rootPost: ThreadPost | null; last: string | null } | null {
  const tree = data.post_tree ?? data.postTree;
  if (!tree || typeof tree !== "object") return null;
  const { children } = nodeParts(tree);
  const rootPost = rec(tree).post ? parsePostNode(tree, group) : null;
  const last = pick(data, "last", "cursor");
  return {
    comments: flattenComments(children, post, group),
    rootPost,
    last: last === undefined ? null : str(last) || null,
  };
}
