# Inbox, conversations and replies: developer notes

What `skool inbox`, `skool thread`, `skool reply` and the MCP read-only mode do, the rules they keep, and what has **not** been checked against the live site. The agent-facing guide (Spanish) is `docs/GUIA-BANDEJA.md`.

## Pieces

| File | Role |
|------|------|
| `src/core/skool-threads.ts` | Pure parsers: feed page, post page, comment tree, mentions, links |
| `src/core/api-fetch.ts` | Classifies an API answer (`session_expired`, `blocked`, `rate_limited`, ...) |
| `src/core/pacer.ts` | One request at a time, a minimum gap, a budget per run |
| `src/core/thread-reader.ts` | Reads the feed and one whole conversation through a paced transport |
| `src/core/inbox-state.ts` | The inbox memory file: items, done ids, tracked posts and conversations, lock |
| `src/core/inbox-runner.ts` | One inbox run: feed, notifications, conversations with news, private messages |
| `src/core/reply.ts` | Where an answer goes, the exact request, the sent log, the send |
| `src/commands/{inbox,thread,reply,inbox-doctor}.ts` | CLI; `fetchInbox`, `runInboxDone`, `runThread`, `runReply` are shared with the MCP server |
| `src/mcp/tools.ts` | `buildServer({ readOnly, allowReply })` and the read-only allowlist |

## How Skool is read

Skool has no public API for posts, comments or messages. Two sources are used, both with the saved session cookies and plain `fetch` (no browser, except the existing firewall-token refresh):

- **Pages** (`www.skool.com`): the `__NEXT_DATA__` JSON of the community page (`pageProps.postTrees`) and of a post page (`pageProps.postTree`).
- **Internal API** (`api2.skool.com`): `/self`, `/self/notifications`, `/self/chat-channels`, `/channels/{id}/messages`, `/posts/{id}/comments`, and for writing `POST /posts?follow=true`.

A comment is a post with a root (the publication) and a parent (the publication, or the comment it answers). Skool shows two levels: comments and replies. An answer to a reply hangs from the first-level comment and mentions the person answered.

## One inbox run

1. **Feed** (up to 3 pages): a post never seen and newer than the starting point is an item. A post whose last-comment time or comment count moved is marked `dirty`. The scan stops at the first non-pinned post with nothing new (the feed is ordered by latest activity).
2. **Notifications** (one request): a comment, reply or mention notification newer than the starting point marks its post `dirty`, even if the feed scan did not reach it.
3. **Conversations**: each `dirty` post is read whole (post page, then the comments API if the page did not carry them all). New comments become items. At most 8 per run; the rest stay `dirty` for the next run.
4. **Private messages**: the conversation list (one request); a conversation with a newer last message is read forward from where the previous run stopped.

## Rules the code keeps (and tests check)

- **Read commands never write.** `inbox`, `thread`, `inbox-doctor`, `inbox-done` and `reply --dry-run` only issue GETs. `SkoolApi.apiPost` is called from `sendReply` only.
- **Gentle on the account.** Requests are sequential, at least 1.5 s apart, at most 40 per run. A run that needs more stops with `budget_exhausted` and continues next time. Nothing is randomised: this limits load, it does not disguise anything.
- **Nothing twice, nothing lost.** An item id (`post:<id>`, `comment:<id>`, `dm:<id>`) is delivered until it is marked done, and never again after (done ids are remembered 90 days). State is written to a temp file and renamed; the previous file is kept as `.bak`. A damaged state file is an error (`state_error`), never a silent restart.
- **Never guess.** An undated comment is not treated as new. A page that is not what was asked for is `session_expired`, `no_access` or `structure_changed`, never an empty list. A post is cleared from `dirty` only after its comments were read; a partial read that found nothing is retried (3 runs).
- **The first run is a starting point.** Nothing created before it is an item, unless `--since` moves the starting point back. Never further than 60 days.
- **Own content is not news.** Posts, comments and messages by the session's account are context, not items.
- **One operation per group at a time**, across processes (lock file) and inside one process (the MCP server).
- **A reply is what was previewed.** `--dry-run` prints the exact request and a `confirm` fingerprint; sending with `--confirm` refuses if the request differs. The MCP tool `skool_reply` requires it.
- **No accidental repeats.** Before sending, the request's hash (post, parent, normalised text) is written to the sent log. The same text to the same place within 7 days is refused (`duplicate`). A network failure mid-send is `unknown_outcome` and is not retried. A refusal by Skool leaves no trace. Two sends are at least 20 s apart.
- **Logs carry counts and codes**, never names or texts. The sent log carries hashes and ids, never texts.
- **MCP read-only is an allowlist.** A tool not in `READ_ONLY_TOOLS` does not exist in read-only mode, so a new tool is hidden until it is listed on purpose. An unknown command-line option stops the server instead of falling back to every tool.

## Not verified against the live site

All of this was written from public descriptions of Skool's internals, without access to the site. The tests prove the logic against a pretend community (`tests/helpers/fake-community.ts`) that answers the way the parsers expect; they do not prove that Skool answers that way. `skool inbox-doctor` checks most of these on a real group and prints counts and field names only.

| Assumption | If wrong | Checked by `inbox-doctor` |
|------------|----------|---------------------------|
| The community page carries `pageProps.postTrees` with `{ post, user }` | Feed fails with `structure_changed` | yes (`feed`) |
| A feed post carries a comment count (`metadata.comments`, `numComments`, ...) or a last-comment time (`metadata.lastComment`, ...) | New comments are found only through notifications; `threads` reports `structure_changed` | yes (`withCommentCount`, `withLastCommentTime`) |
| The feed is ordered by latest activity | The early stop may skip a post with news; notifications still catch comments addressed to the owner | yes (`orderedByLatestActivity`) |
| `pageProps.currentGroup.id` is the group id | Long conversations cannot be completed (`partial`); `reply --post` fails with `structure_changed` | yes (`groupIdOnPage`) |
| A post page is `/<group>/<slug>` and carries `pageProps.postTree` with comments under `children` | `thread` fails with `structure_changed` | yes (`conversation`) |
| `GET /posts/{id}/comments?group-id=…&limit=25&pinned=true`, `&tail=true`, `&created-gt=…` return `post_tree.children` | Long conversations stay `partial` | yes, when the chosen post has more comments than its page carries |
| The comment count includes replies | A complete read may be reported as `partial`, or the reverse | yes (`declaredComments` vs `readComments`) |
| Feed pages are `?p=N` | Only the first page of the feed is scanned | no |
| A comment link is `?p=<first 8 characters of its id>` | Links open the post but not the comment | no (open one by hand) |
| Notifications carry `action`, `created_at` and a link in `metadata.data` (`link_as` or `link`) | Notifications cannot point at conversations | yes (`withLinkToThisGroup`, `action:*`) |
| Chat channels carry `last_message_at`; messages carry `metadata.src` and `metadata.content` | Private messages are not delivered | yes (`messages`, with `--messages`) |
| `messages?after=<id>` returns the messages after that id, oldest first | Long private conversations may be re-read each run | partly |
| Reading chat messages through the API does not mark them as read in Skool | The owner loses unread badges; run with `--no-messages` | **no: watch for it on the first real run** |
| A private conversation opens at `/chat?ch=<channelId>` | The item's link is wrong | no |
| `POST /posts?follow=true` with `{ post_type: "comment", group_id, root_id, parent_id, metadata: { content, attachments: "", action: 0, video_ids: "" } }` publishes a comment | `reply` fails; nothing is published, or Skool rejects it | **no: needs one real, approved comment** |
| The session token's payload carries the account id | One extra request (`/self`) per run | yes (`accountIdReadable`) |

## Terms of use

Skool's terms (section 4) and platform policy forbid automated access and automated posting. This tooling keeps the load small and never publishes without an explicit, per-message approval, but that does not make it permitted. The account owner decides whether and how far to use it.
