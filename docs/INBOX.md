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
- **Never guess.** An undated comment is not treated as new. A page that is not what was asked for is `session_expired`, `no_access` or `structure_changed`, never an empty list (one diagnosis, `src/core/wrong-page.ts`, shared with the watcher). A post is cleared from `dirty` only after its comments were read; a partial read that found nothing is retried (3 runs).
- **The first run is a starting point.** Nothing created before it is an item, unless `--since` moves the starting point back. Never further than 60 days.
- **Own content is not news.** Posts, comments and messages by the session's account are context, not items.
- **One operation per group at a time**, across processes (lock file) and inside one process (the MCP server).
- **A reply is what was previewed.** `--dry-run` prints the exact request and a `confirm` fingerprint; sending with `--confirm` refuses if the request differs. The MCP tool `skool_reply` requires it.
- **No accidental repeats.** Before sending, the request's hash (post, parent, normalised text) is written to the sent log. The same text to the same place within 7 days is refused (`duplicate`). A network failure mid-send is `unknown_outcome` and is not retried. A refusal by Skool leaves no trace. Two sends are at least 20 s apart.
- **Logs carry counts and codes**, never names or texts. The sent log carries hashes and ids, never texts.
- **MCP read-only is an allowlist.** A tool not in `READ_ONLY_TOOLS` does not exist in read-only mode, so a new tool is hidden until it is listed on purpose. An unknown command-line option stops the server instead of falling back to every tool.

## What the live site confirmed, and what it has not

The first pass against a real group was on 2026-12-12, on a community that had not opened yet: the owner alone, two posts of their own, no comments, no pending requests, no private conversations. It confirmed the parts below marked **seen**, and showed that an empty community must not be read as a broken one. Everything marked **not yet** needs real activity (a comment, a reply, a private message). The tests prove the logic against a pretend community (`tests/helpers/fake-community.ts`); its `asSeenLive()` switch reproduces the shapes that were seen. `skool inbox-doctor` checks these on a real group and prints counts and field names only.

`inbox-doctor` has three results per check: `OK`, `FAIL`, and `N/A` ("no data to check": there is nothing in the group to check it with). `N/A` is not a failure and does not change the exit code.

| Assumption | Status | If wrong | Checked by `inbox-doctor` |
|------------|--------|----------|---------------------------|
| The community page carries `pageProps.postTrees`; each node is `{ post }` with the author at `post.user` (or next to it, as `user`) | **seen** | Feed fails with `structure_changed` | yes (`feed`) |
| `pageProps.currentGroup.id` is the group id | **seen** | Long conversations cannot be completed (`partial`); `reply --post` fails with `structure_changed` | yes (`groupIdOnPage`) |
| A post page is `/<group>/<slug>` and carries `pageProps.postTree`; it says how many comments the post has, even zero | **seen** (with zero comments) | `thread` fails with `structure_changed` | yes (`conversation`, `commentCountField`) |
| A feed post WITHOUT comments carries neither a comment count nor a last-comment time | **seen** | (this is the empty state: zero comments, status `ok`) | yes (`feed` is `N/A`) |
| A feed post WITH comments carries the count as `metadata.comments` (or `numComments`, `num_comments`, `commentCount`, `comment_count`) or the time as `metadata.lastComment` (or `last_comment`, `lastCommentAt`, `last_comment_at`) | **not yet** | See "While the comment fields are not proven" below; with proof, `threads` reports `structure_changed` | yes (`commentCountField`, `lastCommentField`; `FAIL` if a post with comments shows neither) |
| Posts carry `post.updatedAt`, and a new comment moves it | `updatedAt` **seen**; that a comment moves it, **not yet** | The fallback below misses comments; notifications still catch those addressed to the owner | partly (`withUpdatedAt`) |
| Comments hang under `children` of the post tree, replies under the comment's `children` | **not yet** | Comments are not read | yes, once a comment exists (`conversation`; with `--shape`, the field names of the tree) |
| The comment count includes replies | **not yet** | A complete read may be reported as `partial`, or the reverse | yes (`declaredComments` vs `readComments`) |
| `GET /posts/{id}/comments?group-id=…&limit=25&pinned=true`, `&tail=true`, `&created-gt=…` return `post_tree.children` | **not yet** | Long conversations stay `partial` | yes, when the chosen post has more comments than its page carries |
| The feed is ordered by latest activity | **not yet** (one loose post) | The early stop may skip a post with news; notifications still catch comments addressed to the owner | yes (`orderedByLatestActivity`) |
| Feed pages are `?p=N` | **not yet** | Only the first page of the feed is scanned | no |
| A comment link is `?p=<first 8 characters of its id>` | **not yet** | Links open the post but not the comment | no (open one by hand) |
| Notifications carry `action`, `created_at` and, inside `metadata.data` (JSON), `link_as`, `link_href`, `post_id`, `root_post_id` | **seen** | Notifications cannot point at conversations | yes (`withLinkToThisGroup`, `action:*`) |
| Notifications about comments, replies and mentions have an `action` containing "comment", "mention" or "reply" | **not yet** (seen so far: `complete-profile`, `new-post-user-following`) | Those notifications are ignored; the feed still finds the comments | yes (`action:*` lists them) |
| An account without private conversations gets an answer with no `channels` list | **seen** | (this is the empty state: zero conversations, status `ok`) | yes (`messages` is `N/A`, `answerShape`) |
| Chat channels come in `channels[]` with `last_message_at`; messages carry `metadata.src` and `metadata.content` | **not yet** | Private messages are not delivered; a non-empty list under another name is reported as `structure_changed` | yes (`messages`, with `--messages`) |
| `messages?after=<id>` returns the messages after that id, oldest first | **not yet** | Long private conversations may be re-read each run | partly |
| Reading chat messages through the API does not mark them as read in Skool | **not yet** | The owner loses unread badges; run with `--no-messages` | **no: watch for it on the first real run** |
| A private conversation opens at `/chat?ch=<channelId>` | **not yet** | The item's link is wrong | no |
| `POST /posts?follow=true` with `{ post_type: "comment", group_id, root_id, parent_id, metadata: { content, attachments: "", action: 0, video_ids: "" } }` publishes a comment | **not yet** | `reply` fails; nothing is published, or Skool rejects it | **no: needs one real, approved comment** |
| The session token's payload carries the account id | **seen** | One extra request (`/self`) per run | yes (`accountIdReadable`) |
| A valid session of an account outside the group gets the group's public ("about") page | **seen** | (reported as `no_access`, with the advice to sign in with the owner's account) | yes (`feed` fails with `no_access`); also `skool whoami` |

### Empty is not broken

- **No comments.** A post that says nothing about comments has zero. The inbox stays `ok`.
- **No conversations.** An answer without a `channels` list is an empty list. It is only `structure_changed` with a sign of a change: `channels` of another type, a non-empty list under another name, or no list for an account whose conversations were seen before.

### While the comment fields are not proven

Until the feed has shown a comment count or a last-comment time on some post (remembered as `feedCommentFieldsSeenAt` in the state file), it is not proven that this program reads them where Skool puts them. During that time, and only then, the inbox also:

- reads a new post once (one request), in case it already has comments;
- re-reads a post that says nothing about comments when its `updatedAt` moved (one request; an edit or a like can cause it too).

If a post turns out to have comments while the feed has never shown a count or a time for any post, that is proof of a changed structure: `threads` reports `structure_changed` and the run is `degraded` (comments keep being found through the two fallbacks and through notifications). Once the fields are proven, silence means zero and neither fallback runs.

## Terms of use

Skool's terms (section 4) and platform policy forbid automated access and automated posting. This tooling keeps the load small and never publishes without an explicit, per-message approval, but that does not make it permitted. The account owner decides whether and how far to use it.
