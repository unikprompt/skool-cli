/**
 * Writing a comment on a post, or a reply to a comment. The ONLY code path
 * of the inbox features that writes to Skool.
 *
 * In Skool a comment is a post with a root (the publication) and a parent:
 * the publication itself for a comment, or the first-level comment for a
 * reply. There are only two levels.
 *
 * Safety: the exact request can be shown without sending it (dry run); the
 * same text is never sent twice to the same place by accident; and a send
 * whose outcome is unknown is reported as such instead of being retried.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ApiFailKind, ApiPoster } from "./api-fetch.js";
import { acquireSendLock, loadInboxState, sentLogPath } from "./inbox-state.js";
import { commentUrl, mentionSyntax, parsePostRef, readableText, type Person } from "./skool-threads.js";
import { findPostById, readThread, type CommunityProblemKind, type CommunityTransport } from "./thread-reader.js";

const API_BASE = "https://api2.skool.com";
export const MAX_REPLY_LENGTH = 10_000;
const DUPLICATE_WINDOW_MS = 7 * 86_400_000;
export const DEFAULT_WRITE_GAP_MS = 20_000;

export interface ReplyTarget {
  groupId: string;
  postId: string;
  /** The post id (a comment on the post) or a first-level comment id (a reply) */
  parentId: string;
}

export interface ReplyRequest {
  method: "POST";
  url: string;
  path: string;
  body: Record<string, unknown>;
}

/** The exact request that publishes a comment. Pure. */
export function buildReplyRequest(target: ReplyTarget, text: string): ReplyRequest {
  const path = "/posts?follow=true";
  return {
    method: "POST",
    url: `${API_BASE}${path}`,
    path,
    body: {
      post_type: "comment",
      group_id: target.groupId,
      root_id: target.postId,
      parent_id: target.parentId,
      metadata: { content: text, attachments: "", action: 0, video_ids: "" },
    },
  };
}

export type ReplyErrorCode =
  | ApiFailKind
  | CommunityProblemKind
  | "empty_text"
  | "too_long"
  | "bad_target"
  | "item_not_found"
  | "not_supported"
  | "target_not_found"
  | "duplicate"
  | "confirm_mismatch"
  | "locked"
  | "unknown_outcome"
  | "state_error";

export interface ReplyError {
  code: ReplyErrorCode;
  message: string;
  hint: string;
}

const REPLY_HINTS: Partial<Record<ReplyErrorCode, string>> = {
  empty_text: "Give the text with --text or --file.",
  too_long: `Shorten the text (limit ${MAX_REPLY_LENGTH} characters).`,
  bad_target: "Say where to answer with --item <inbox id>, or --post <link, slug or id> and optionally --to <comment id>.",
  item_not_found: "That item is not waiting in the inbox (already handled, or never there). Use --post and --to instead.",
  not_supported: "Private messages are not answered with this command.",
  target_not_found: "That comment is not in the conversation. Read it with `skool thread` and use an id from there.",
  duplicate: "This exact text was already sent to this place. If it really must go again, add --allow-duplicate.",
  confirm_mismatch:
    "What would be sent now is not what was previewed (the text or the place changed). Nothing was published. Preview again and show the new preview to the owner.",
  locked: "Another comment is being sent right now. Nothing was published by this call. Try again in a minute.",
  unknown_outcome:
    "The connection failed while sending, so the comment may or may not have been published. Read the conversation with `skool thread` before sending again.",
  session_expired: "The Skool session expired. The owner must run `skool login` in a terminal.",
  no_session: "There is no saved Skool session. The owner must run `skool login` in a terminal.",
  blocked: "Skool's firewall refused the request. Nothing was published. Wait at least 15 minutes.",
  rate_limited: "Skool said there were too many requests. Nothing was published. Wait at least 15 minutes.",
  no_access: "This account may not comment there. Nothing was published.",
  not_found: "The post or comment no longer exists. Nothing was published.",
  http_error: "Skool refused the request. Nothing was published.",
  bad_response: "Skool answered in an unexpected shape. Read the conversation with `skool thread` to see whether the comment is there.",
  structure_changed: "Skool answered in a shape this program does not know. Run `skool inbox-doctor`.",
  state_error: "The inbox memory file is damaged.",
};

export function replyError(code: ReplyErrorCode, message: string): ReplyError {
  return { code, message, hint: REPLY_HINTS[code] ?? "" };
}

/**
 * A short fingerprint of the exact request. A preview hands it out, and a
 * later send can demand it, so what is published is what was shown.
 */
export function confirmToken(request: Pick<ReplyRequest, "path" | "body">): string {
  return createHash("sha256").update(`${request.path}\n${JSON.stringify(request.body)}`).digest("hex").slice(0, 12);
}

/** Returns an error if the text cannot be sent as it is. */
export function checkReplyText(text: string): ReplyError | null {
  if (text.trim() === "") return replyError("empty_text", "The text is empty");
  if (Array.from(text).length > MAX_REPLY_LENGTH) return replyError("too_long", `The text has more than ${MAX_REPLY_LENGTH} characters`);
  return null;
}

// ------------------------------------------------------------------
// Where the answer goes
// ------------------------------------------------------------------

export interface ReplySpec {
  /** An inbox item id ("comment:<id>" or "post:<id>") */
  item?: string;
  /** A post: link, slug or id */
  post?: string;
  /** A comment of that post to answer: its id, or the first characters of it */
  to?: string;
}

export interface ResolvedReply {
  target: ReplyTarget;
  /** comment = on the post, reply = under a comment */
  kind: "comment" | "reply";
  post: { id: string; title: string; url: string };
  /** What is being answered (replies only) */
  inReplyTo: { id: string; author: Person; text: string } | null;
  /** Skool's mention of that person, for when a reply answers another reply */
  mention: string | null;
  /** Link to the place where the comment will appear */
  url: string;
  /** The inbox item this answers, if it was given */
  itemId: string | null;
}

export type ResolveResult = { ok: true; resolved: ResolvedReply } | { ok: false; error: ReplyError };

/**
 * Work out exactly where an answer goes. With an inbox item this needs no
 * network. With a post reference it READS the conversation (never writes)
 * to make sure the post and the comment exist.
 */
export async function resolveReply(t: CommunityTransport, group: string, spec: ReplySpec): Promise<ResolveResult> {
  if (spec.item) {
    let state;
    try {
      state = loadInboxState(group);
    } catch (error) {
      return { ok: false, error: replyError("state_error", (error as Error).message) };
    }
    const item = state?.items[spec.item.trim()];
    if (!state || !item) return { ok: false, error: replyError("item_not_found", `No waiting inbox item "${spec.item}"`) };
    if (!item.replyTo || !item.context.post) {
      return { ok: false, error: replyError("not_supported", "That item cannot be answered with a comment") };
    }
    if (!state.groupId) {
      return { ok: false, error: replyError("structure_changed", "The group id is not known yet; run `skool inbox` once more") };
    }
    const isReply = item.replyTo.parentId !== item.replyTo.postId;
    return {
      ok: true,
      resolved: {
        target: { groupId: state.groupId, postId: item.replyTo.postId, parentId: item.replyTo.parentId },
        kind: isReply ? "reply" : "comment",
        post: { id: item.context.post.id, title: item.context.post.title, url: item.context.post.url },
        inReplyTo: item.type === "post" ? null : { id: item.id.replace(/^comment:/, ""), author: item.author, text: item.text },
        mention: item.replyTo.mention,
        url: item.type === "post" ? item.url : item.url,
        itemId: item.id,
      },
    };
  }

  if (!spec.post) return { ok: false, error: replyError("bad_target", "No target given") };
  const ref = parsePostRef(spec.post);
  if (ref.group && ref.group !== group) {
    return { ok: false, error: replyError("bad_target", `That link belongs to "${ref.group}", not to "${group}"`) };
  }
  let slug = ref.slug;
  if (!slug && ref.id) {
    const found = await findPostById(t, group, ref.id);
    if (!found.ok) return { ok: false, error: replyError(found.problem.kind, found.problem.detail) };
    slug = found.post.slug;
  }
  if (!slug) return { ok: false, error: replyError("bad_target", `Could not understand the post reference "${spec.post}"`) };

  const read = await readThread(t, group, slug);
  if (!read.ok) return { ok: false, error: replyError(read.problem.kind, read.problem.detail) };
  if (!read.groupId) {
    return { ok: false, error: replyError("structure_changed", "The post page does not carry the group id") };
  }
  const post = read.thread.post;
  const wanted = (spec.to ?? ref.commentPrefix ?? "").trim().replace(/^comment:/, "");
  if (!wanted) {
    return {
      ok: true,
      resolved: {
        target: { groupId: read.groupId, postId: post.id, parentId: post.id },
        kind: "comment",
        post: { id: post.id, title: post.title, url: post.url },
        inReplyTo: null,
        mention: null,
        url: post.url,
        itemId: null,
      },
    };
  }
  const matches = read.thread.comments.filter((c) => c.id === wanted || (wanted.length >= 8 && c.id.startsWith(wanted)));
  if (matches.length !== 1) {
    const why =
      matches.length > 1
        ? `"${wanted}" matches ${matches.length} comments; give the whole id`
        : `No comment "${wanted}" in that conversation${read.complete ? "" : " (the conversation could only be read in part)"}`;
    return { ok: false, error: replyError("target_not_found", why) };
  }
  const comment = matches[0];
  return {
    ok: true,
    resolved: {
      target: { groupId: read.groupId, postId: post.id, parentId: comment.topLevelId },
      kind: "reply",
      post: { id: post.id, title: post.title, url: post.url },
      inReplyTo: { id: comment.id, author: comment.author, text: readableText(comment.text) },
      mention: comment.depth === 2 && comment.author.id ? mentionSyntax(comment.author) : null,
      url: comment.url,
      itemId: null,
    },
  };
}

// ------------------------------------------------------------------
// Sending, with a record of what was sent
// ------------------------------------------------------------------

interface SentEntry {
  hash: string;
  at: string;
  postId: string;
  parentId: string;
  /** sending = in flight, sent = Skool accepted it, unknown = the connection failed mid-way */
  status: "sending" | "sent" | "unknown";
  commentId?: string | null;
}

function loadSentLog(group: string): SentEntry[] {
  const path = sentLogPath(group);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as { entries?: SentEntry[] };
    return Array.isArray(data.entries) ? data.entries : [];
  } catch {
    // An unreadable record must not be read as "nothing was ever sent"
    throw new Error(`The record of sent comments is unreadable: ${path}`);
  }
}

function saveSentLog(group: string, entries: SentEntry[]): void {
  const path = sentLogPath(group);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ entries: entries.slice(-500) }, null, 2), { encoding: "utf-8", mode: 0o600 });
  renameSync(tmp, path);
}

export function replyHash(target: Pick<ReplyTarget, "postId" | "parentId">, text: string): string {
  const normal = text.trim().replace(/\s+/g, " ");
  return createHash("sha256").update(`${target.postId}|${target.parentId}|${normal}`).digest("hex");
}

export interface SendDeps {
  apiPost: ApiPoster;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface SendOptions {
  allowDuplicate?: boolean;
  /** Minimum time between two published comments (ms) */
  writeGapMs?: number;
}

export type SendResult =
  | { ok: true; commentId: string | null; request: ReplyRequest }
  | { ok: false; error: ReplyError; request: ReplyRequest };

/** Publish the comment. This writes to Skool. */
export async function sendReply(
  deps: SendDeps,
  group: string,
  target: ReplyTarget,
  text: string,
  options: SendOptions = {}
): Promise<SendResult> {
  const request = buildReplyRequest(target, text);
  const bad = checkReplyText(text);
  if (bad) return { ok: false, error: bad, request };

  // One send at a time: otherwise two identical sends could both pass the repeat check
  const release = acquireSendLock(group, deps.now());
  if (!release) return { ok: false, error: replyError("locked", "Another comment is being sent for this group"), request };
  try {
    let log: SentEntry[];
    try {
      log = loadSentLog(group);
    } catch (error) {
      return { ok: false, error: replyError("state_error", (error as Error).message), request };
    }
    const now = deps.now();
    const hash = replyHash(target, text);
    const twin = log.find((e) => e.hash === hash && now.getTime() - Date.parse(e.at) < DUPLICATE_WINDOW_MS);
    if (twin && !options.allowDuplicate) {
      const what =
        twin.status === "sent"
          ? `This exact text was already published there on ${twin.at}`
          : `This exact text was being sent there on ${twin.at} and it is not known whether it was published`;
      return { ok: false, error: replyError("duplicate", what), request };
    }

    // Never two comments in quick succession
    const gap = options.writeGapMs ?? DEFAULT_WRITE_GAP_MS;
    const last = log.reduce((acc, e) => Math.max(acc, Date.parse(e.at) || 0), 0);
    const wait = last + gap - now.getTime();
    if (wait > 0) await (deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(wait);

    // Written down BEFORE sending: if the program dies mid-way, the next attempt is refused as a possible repeat
    const entry: SentEntry = { hash, at: deps.now().toISOString(), postId: target.postId, parentId: target.parentId, status: "sending" };
    const others = log.filter((e) => e !== twin);
    saveSentLog(group, [...others, entry]);

    const res = await deps.apiPost(request.path, request.body);
    if (res.ok) {
      const commentId = typeof res.data.id === "string" && res.data.id ? res.data.id : null;
      saveSentLog(group, [...others, { ...entry, status: "sent", commentId }]);
      return { ok: true, commentId, request };
    }
    if (res.kind === "network" || res.kind === "bad_response") {
      saveSentLog(group, [...others, { ...entry, status: "unknown" }]);
      return {
        ok: false,
        error: replyError(res.kind === "network" ? "unknown_outcome" : "bad_response", res.detail),
        request,
      };
    }
    // Skool answered with a refusal: nothing was published, so this attempt leaves no trace
    saveSentLog(group, twin ? [...others, twin] : others);
    return { ok: false, error: replyError(res.kind, res.detail), request };
  } finally {
    release();
  }
}

/** Link to a comment just published, when Skool returned its id */
export function publishedUrl(group: string, postUrlText: string, commentId: string | null): string {
  if (!commentId) return postUrlText;
  const slug = parsePostRef(postUrlText).slug;
  return slug ? commentUrl(group, slug, commentId) : postUrlText;
}
