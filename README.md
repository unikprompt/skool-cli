# skool-cli

CLI, MCP Server, and programmatic API for [Skool.com](https://www.skool.com) automation. 42 commands covering courses, lessons, events, posts, members, analytics, group settings, user profile, notifications, chat, and a group watcher that alerts via Telegram when someone requests to join, joins, or leaves.

**Skool has no public API.** This tool uses browser automation (Playwright) for auth and Skool's internal API for all content operations.

## Quick Start

```bash
npm install -g skool-cli
npx playwright install chromium
skool login --email you@email.com --password yourpass
```

## Credential Security

After a successful login, skool-cli stores the browser session it needs for
later commands in `~/.skool-cli/auth-state.json` (or in
`$SKOOL_CLI_DATA_DIR/auth-state.json` when that environment variable is set).
This file contains authentication cookies and must be treated like a password.

On macOS and Linux, skool-cli automatically:

- creates the data directory with permissions `0700`;
- writes `auth-state.json` with permissions `0600`;
- writes the optional `telegram.json` bot configuration with permissions
  `0600`; and
- repairs more permissive permissions from older installations the next time
  the relevant file is read or saved.

No extra flag or setup step is required. Log in and use the CLI normally:

```bash
skool login --email you@email.com --password yourpass
skool whoami --group my-community
```

Windows uses the account's normal filesystem ACLs because POSIX permission
bits are not available. On every platform, do not commit, copy, or share files
from the skool-cli data directory. Avoid using a shared OS account, and remember
that supplying a password directly on the command line may save it in shell
history; prefer a temporary environment variable or another history-safe
method supported by your shell.

## Commands (47)

### Authentication

```bash
skool whoami -g my-community                    # is the session active, and can this account see the group?
skool login --email you@email.com               # asks for the password, hidden
skool login --email you@email.com --password yourpass
skool login --email you@email.com --force       # sign in again even if the saved session still works
```

`skool login` signs in from a browser that does not carry the saved session, and replaces the saved session only when the new sign-in worked. If the saved session is still accepted it says so, with its expiry date, and changes nothing. When it fails it says why (firewall or verification page, rejected email or password, changed page) and at which address and page title the browser ended, with a non-zero exit code.

### Courses

```bash
# Create (with optional cover image and privacy)
skool create-course -g my-community -t "Course Name" -d "Description" --cover cover.jpg --privacy level

# Edit
skool edit-course --id COURSE_ID --title "New Name" --description "New desc" --cover new.jpg -g my-community

# List, move, duplicate, delete
skool list-courses -g my-community --json
skool move-course --id COURSE_ID --direction right
skool duplicate-course --id COURSE_ID
skool delete-course --id COURSE_ID
```

### Lessons

```bash
# Create (with video, resources, images, folder placement)
skool create-lesson -g my-community -m "Module" --course "Course" -t "Title" \
  -f lesson.md --video "https://youtu.be/xxx" \
  --resource "Docs::https://docs.example.com" --folder "Module 1"

# Edit, move, delete, list
skool edit-lesson --id PAGE_ID --title "New" --file updated.md --video "url" --resource "title::url"
skool move-lesson --id PAGE_ID --target-folder "Module 2" -g my-community --course "Course"
skool delete-lesson --id PAGE_ID
skool list-lessons -g my-community --course "Course" --json

# Create folders
skool create-folder -g my-community --course "Course" -t "Module Name"
```

### Calendar Events

```bash
# Create (one-time or recurring with cover)
skool create-event -g my-community -t "Weekly Q&A" \
  --start "2026-04-07T20:00:00-04:00" --end "2026-04-07T21:00:00-04:00" \
  --repeat "weekly:mon" --cover event.jpg -d "Description"

# Edit (preserves recurrence unless --repeat specified)
skool edit-event --id EVENT_ID -g my-community --title "New" --repeat "weekly:tue"

# List, delete
skool list-events -g my-community --json
skool delete-event --id EVENT_ID
```

### Community Posts

```bash
# Create, edit, delete (via API, resolves category by name)
skool create-post -g my-community -t "Title" -b "Body" -c "General"
skool edit-post --id POST_ID --title "Updated" --body "New body"
skool delete-post --id POST_ID

# List posts and categories
skool get-posts -g my-community --json
skool get-categories -g my-community
```

### Members & Leaderboard

```bash
skool get-members -g my-community --search "name" --json   # first page only
skool get-members -g my-community --all --json             # every page; fails rather than return a partial list
skool get-leaderboard -g my-community --period 30d --json
```

### Analytics

```bash
skool get-analytics -g my-community --json
# Returns: members, visitors, signups, conversion rate, MRR
```

### Group Settings

```bash
# Settings > General description
skool edit-about -g my-community -d "Group description"

# About page landing description
skool edit-about -g my-community --about "Landing page text (max 1000 chars)"

# Display name
skool edit-about -g my-community -n "New Group Name"
```

### User Profile

```bash
# Get your profile (name, bio, social links, etc.)
skool get-profile
skool get-profile --json

# Edit profile fields
skool edit-profile --bio "New bio" --location "Fort Myers, FL"
skool edit-profile --website "https://example.com" --twitter "https://x.com/user"
skool edit-profile --photo ./my-photo.jpg

# List your communities
skool list-communities
skool list-communities --json
```

### Notifications

```bash
skool get-notifications --json
skool mark-notifications-read
```

### Chat

```bash
# List conversations
skool get-chats --json

# Read messages
skool get-chat-messages --channel CHANNEL_ID --json

# Send a message
skool send-chat-message --channel CHANNEL_ID -m "Hey!"
```

### Inbox, Conversations and Replies

For an assistant that attends a community: see what is new with its context, and answer only what the owner approved.

```bash
# Check that the group can be read (prints counts and field names only, never names or texts)
skool inbox-doctor -g my-community

# Everything new since last time. The first run only takes the starting point
# (add --since 24h to start from a day back)
skool inbox -g my-community --json

# What is waiting, without touching Skool
skool inbox -g my-community --json --no-fetch

# A whole conversation: the post with every comment and reply, in order
skool thread https://www.skool.com/my-community/some-post -g my-community --json

# See exactly what would be sent. Sends nothing.
skool reply -g my-community --item comment:0f3c... --text "Thanks for asking!" --dry-run

# Publish exactly that (the fingerprint comes from the dry run)
skool reply -g my-community --item comment:0f3c... --text "Thanks for asking!" --confirm 3fa9c2d17b0e

# Comment on a post, or reply to a comment, without going through the inbox
skool reply -g my-community --post some-post --text "Welcome!"
skool reply -g my-community --post some-post --to COMMENT_ID --text "Good point"

# Mark items as handled (local only)
skool inbox-done comment:0f3c... -g my-community
```

- **`skool inbox`** returns, in one stable JSON document, new posts, new comments on any post, replies and mentions to you, and new private messages. Each item has `id`, `type`, `author`, `text`, `url`, `createdAt` and the `context` needed to answer (post title, the comment it answers, earlier comments of the thread). Items stay in the list until marked with `inbox-done`: nothing is delivered twice as new, and nothing is lost if the process restarts.
- **Read commands never write.** Only `skool reply` without `--dry-run` writes, and it writes one comment per call. It refuses to send the same text to the same place twice, and if the connection drops mid-send it reports `unknown_outcome` instead of retrying.
- **Gentle on the account:** one request at a time, 1.5 s apart, at most 40 per run; what does not fit is read on the next run. Run it every 15 to 30 minutes, not in a loop.
- **Errors have codes** (`session_expired`, `blocked`, `rate_limited`, `structure_changed`, `partial`, ...) with a hint, so a caller can report instead of guessing. Exit codes: `0` ok, `1` bad call, `2` could not read, `3` not published.
- Private messages are delivered in the inbox but are not answered by `skool reply`.

> **Before you use this:** Skool's terms and platform policy forbid automated access and bot posting. This tool keeps the load low and never publishes without an explicit command, but that does not make it permitted; the account owner takes that decision. It was also built without access to the live site: run `skool inbox-doctor` first. Details and the list of unverified assumptions: [docs/INBOX.md](docs/INBOX.md). Guide for the agent, in Spanish: [docs/GUIA-BANDEJA.md](docs/GUIA-BANDEJA.md).

### Watch a Group (Telegram Alerts)

`skool watch` checks a group on a schedule and tells you on Telegram about three things:

- **Pending requests**: someone asked to join (with their answers to your membership questions).
- **Joins**: a new member is in.
- **Departures**: a member is gone. Skool does not notify you of these.

It also alerts you when it **cannot do its job**: the Skool session expired, the page changed, or reads keep failing. The watcher **only reads and alerts**: it never approves, declines, invites, removes or messages anyone.

```bash
# One-time setup
skool login --email you@email.com          # password is asked for, hidden
skool watch --setup-telegram               # bot token + chat id, stored in ~/.skool-cli/telegram.json

# Check that everything can be read (prints counts only, no names)
skool watch-doctor -g my-community

# Run one pass (the first one takes the baseline and says "watcher started")
skool watch -g my-community --once --lang es

# Or keep it in the foreground, one pass every 5 minutes
skool watch -g my-community --interval 5m --lang es
```

Useful options: `--lang es|en` (alert language), `--no-pending` (the account is not an admin), `--daily-summary 9` (a summary after 9:00 local time every day, which doubles as proof the watcher is alive), `--confirm-passes 3` (be stricter before announcing a departure), `--fail-threshold 3`, `--rebaseline` (forget the saved snapshot and start over), `--json`.

`watch-members` and `watch-pending` still exist and run the same engine (`watch --no-pending`, and "requests only").

#### How it avoids false alarms

- The **whole** member list is read, every page. A read only counts as complete if the end of the list was provably reached and no fewer people were read than Skool reports. (Skool's own total leaves the admins out, so reading a few more than it says is normal.)
- A **departure** is announced only when a member is missing from two complete reads in a row (`--confirm-passes`) that are at least 3 minutes apart. Partial or failed reads never count.
- A pending request is forgotten only after two reads without it, so one empty answer from Skool does not make every request be announced again.
- If half the group disappears in a single read, the read is treated as bad and you are told, instead of receiving dozens of fake departures.
- An expired session shows Skool's public page, not an empty group: the watcher recognises it, alerts you, and keeps its member list untouched.
- "No pending requests" is a valid starting point: the first request after an empty list is announced.

#### No lost or repeated alerts

State lives in `~/.skool-cli/watch/<group>.json` (owner-only permissions, written atomically with a `.bak`). Each alert is saved to an outbox in the same write as the snapshot that produced it and removed only when Telegram accepts it. If Telegram is down or the program is killed, the alert goes out on the next pass. Delivery is at-least-once: in the worst case (a crash in the instant after Telegram accepts a message) one alert may arrive twice, never zero times.

- **Telegram not configured yet:** at a terminal, alerts are printed. Unattended (launchd, cron, `--json`), they wait in the outbox and go out once you run `skool watch --setup-telegram`. `watch-service install` refuses to install until Telegram is configured.
- If Telegram rejects the formatting of a message, it is sent again as plain text. An alert is only given up on after it has kept failing for 7 days.
- If the state file cannot be saved (disk full, permissions), the pass stops before sending anything it could not record, and tells you.

#### Failure alerts

| What happens | When you are told |
|---|---|
| Session expired, not logged in, or the account cannot see the list | First failed pass |
| Firewall block, network down, Skool error, page redesigned, list cannot be read whole, pending tab missing | After 3 failed passes in a row (`--fail-threshold`) |
| Still failing | Reminder every 6 hours |
| Working again | Once |
| Session expires within 3 days (when Skool's cookie says so) | Once |

| The watcher itself cannot run: damaged state file, a bad option or config file, a crash, a pass that hangs | Right away, then every 6 hours |

If Telegram itself is unreachable the alerts wait in the outbox, and the log has the details: `~/.skool-cli/logs/watch-<group>.log`. Exit codes of `watch --once`: `0` read (even if degraded), `2` the member list could not be read or the state is damaged, `1` bad options, `3` the pass hung and was cancelled.

#### Run it unattended on macOS (LaunchAgent)

```bash
# See exactly what would be installed (changes nothing)
skool watch-service print -g my-community --lang es --daily-summary 9

# Install and start: one pass every 5 minutes, and at login
skool watch-service install -g my-community --interval 5m --lang es --daily-summary 9

skool watch-service status -g my-community
skool watch-service uninstall -g my-community     # state and logs are kept
```

`install` writes `~/Library/LaunchAgents/com.skool-cli.watch.<group>.plist` and loads it with `launchctl`. launchd runs `skool watch --once` on the interval, so there is no long-lived process to hang or leak. No credentials go into the plist: the agent reads the saved session and `telegram.json` from `~/.skool-cli/`.

Things to know:

- It runs only while the Mac is **on, awake and logged in**. Passes missed during sleep are not replayed; the next pass compares against the last saved snapshot, so joins and departures that happened meanwhile are still reported.
- If the daily summary stops arriving, the watcher is not running.
- Logs: `~/.skool-cli/logs/watch-<group>.log` (one line per pass, rotated at 2 MB) and `watch-<group>.launchd.log` (crashes).
- When the session expires you get a Telegram alert; check with `skool whoami`, run `skool login` again if it says FAIL, and the watcher recovers on its own.
- `skool whoami -g GROUP` answers two questions: is the session active, and can its account see the group. A session of another Skool account is active and still sees nothing of the group (`no_access`): sign in with the account that owns the group, `skool login --force`.
- The plist stores absolute paths to `node` and `skool-cli` (a stable path such as `/opt/homebrew/bin/node` is preferred over a versioned one). If either stops existing after an upgrade, launchd cannot start the watcher and **nothing can alert you**: `skool watch-service status` and `skool watch-doctor` check both paths, and the daily summary going quiet is the sign. Run `install` again after reinstalling Node or skool-cli.
- Chromium (`npx playwright install chromium`) must be installed for the same user. Only when Skool's firewall challenges a request, the watcher opens Skool's home page in a headless browser for a few seconds (the page's own scripts run, as in any visit) to obtain a fresh firewall token. It does not click or submit anything.

On Linux, run `skool watch -g my-community --once` from cron or a systemd timer.

#### Watcher JSON (stable, for other programs)

```bash
skool watch-status -g my-community --json    # last saved snapshot: instant, no network
skool watch -g my-community --once --json    # run a pass now, then print the snapshot plus this pass's events
```

```jsonc
{
  "schemaVersion": 1,
  "group": "my-community",
  "groupName": "My Community",
  "generatedAt": "2026-12-14T15:00:02.000Z",
  "read": {
    "healthy": true,                              // last pass read the member list with no problem
    "lastRunAt": "2026-12-14T15:00:01.000Z",
    "lastOkAt": "2026-12-14T15:00:01.000Z",
    "lastCompleteAt": "2026-12-14T15:00:01.000Z", // `members` is the full list as of this moment
    "consecutiveFailures": 0,
    "problem": null,                              // { kind, detail, at } while failing
    "pendingHealthy": true,
    "pendingLastOkAt": "2026-12-14T15:00:01.000Z"
  },
  "tiers": { "available": false },                // false: every "tier" below is null (see "Tiers")
  "counts": { "members": 2, "pending": 1, "byTier": null, "departuresAwaitingConfirmation": 0 },
  "members": [
    {
      "id": "0f3c...", "handle": "ana-example-1234", "name": "Ana Example",
      "firstName": "Ana", "lastName": "Example", "role": "member",
      "tier": null,                               // "standard" | "premium" | "vip" | ... or null if unknown
      "joinedAt": "2026-12-14T14:02:11.000Z",     // null if Skool gave no date
      "firstSeenAt": "2026-12-14T14:05:00.000Z", "lastSeenAt": "2026-12-14T15:00:01.000Z",
      "status": "active"                          // or "missing_unconfirmed": absent, departure not confirmed yet
    }
  ],
  "pending": [{ "id": "...", "handle": "...", "name": "...", "requestedAt": "...", "firstSeenAt": "..." }],
  "departed": [{ "id": "...", "handle": "...", "name": "...", "tier": null, "joinedAt": "...", "leftDetectedAt": "..." }]
}
```

`watch --once --json` adds `"status"` (`ok`, `degraded`, `failed`, `locked`, `state_error`) and `"events"`. Exit code is `2` when the member list could not be read. Fields are only ever added within a `schemaVersion`.

A program deciding whether someone is still a member should check, in order: `read.lastCompleteAt` is recent enough for its purpose; the person is in `members` with `status: "active"`; and, for paid tiers, `tiers.available` is `true` before trusting `tier`. `departed` keeps the last 500 confirmed departures; `leftDetectedAt` is when the watcher confirmed it, not the exact moment the member left.

#### Tiers (Standard / Premium / VIP)

Skool has no public API and does not document where, or whether, the member list carries each member's tier. skool-cli does **not guess**: until you tell it which field holds the tier, `tier` is `null` and `tiers.available` is `false`.

To find out what your group exposes (owner or admin session):

```bash
skool watch-doctor -g my-community --probe
# Lists the field names and value shapes Skool sends per member (no values, no names),
# and points at the ones that look like tier or billing data.

skool watch-doctor -g my-community --values member.metadata.someField
# Shows the distinct values of ONE field with counts. This prints real data: use it on non-personal fields.
```

If a field carries it, create `~/.skool-cli/watch/<group>.config.json`:

```json
{
  "tier": {
    "field": "member.metadata.someField",
    "map": { "value-skool-uses-for-premium": "premium", "value-skool-uses-for-vip": "vip" },
    "whenMissing": "standard"
  }
}
```

`map` translates Skool's raw values (a plan name, a price, a product id) into your tier names; `whenMissing` is the tier to assume when the field is absent. With this in place the watcher also announces **tier changes** (upgrades, downgrades, cancellations back to the free tier), and `get-members --all` includes the tier. If no field carries it, the tier cannot be read from the member list and the JSON keeps saying so.

## Content Format

Lessons support full markdown with auto-upload of local images:

```markdown
## Heading
**Bold**, *italic*, ***both***, ~~strike~~, `code`
- Bullet lists
1. Numbered lists
[Links](url) and ![images](./local.jpg)
> Blockquotes
```code blocks```
---
```

## Programmatic API

```typescript
import { SkoolClient } from 'skool-cli';

const client = new SkoolClient();
await client.login('you@email.com', 'yourpass');

// Courses
await client.createCourse({ group: 'my-community', title: 'Course', coverImage: './cover.jpg' });
const { courses } = await client.listCourses('my-community');
await client.editCourse({ id: courses[0].id, title: 'Updated' });
await client.moveCourse(courses[0].id, 'right');
await client.duplicateCourse(courses[0].id);

// Lessons with video, resources, and local images
await client.createLesson({
  group: 'my-community', module: 'Mod', title: 'Lesson',
  markdownContent: '## Hello\n\n![photo](./img.jpg)',
  videoUrl: 'https://youtu.be/xxx',
  resources: [{ title: 'Docs', link: 'https://docs.example.com' }],
});
await client.editLesson({ id: 'id', title: 'Updated', markdownContent: '## New' });
await client.moveLesson({ id: 'id', targetFolder: 'Mod 2', group: 'my-community', course: 'Course' });

// Events with recurrence
await client.createEvent({
  group: 'my-community', title: 'Q&A',
  startTime: '2026-04-07T20:00:00-04:00', endTime: '2026-04-07T21:00:00-04:00',
  recurrence: { frequency: 'weekly', interval: 1, days: [1] },
});
await client.editEvent({ id: 'id', group: 'my-community', title: 'Updated', repeat: 'weekly:tue' });

// Posts (API-based, resolves categories by name)
await client.createPost({ group: 'my-community', title: 'Hello!', body: 'Post body', category: 'General' });
await client.editPost({ id: 'id', title: 'Updated', body: 'New body' });

// Analytics & Leaderboard
const { data } = await client.getAnalytics('my-community');
const { users, levels } = await client.getLeaderboard('my-community', '30d');

// Group settings
await client.editAbout({ group: 'my-community', aboutDescription: 'Landing page text' });

// User profile
const { profile } = await client.getProfile();
const { communities } = await client.listCommunities();
await client.editProfile({ bio: 'New bio', location: 'City' });

// Notifications & Chat
const { notifications } = await client.getNotifications();
await client.markNotificationsRead();
const { channels } = await client.getChats();
const { messages } = await client.getChatMessages(channels[0].id);
await client.sendChatMessage(channels[0].id, 'Hello!');

// Pending membership requests (requires admin/moderator auth)
const { pending } = await client.getPendingMembers('my-community');
// Returns: { id, name, firstName, lastName, bio, photoUrl, requestedAt, questions[] }

// Any Skool page's data with the saved session, with the failure reason when it cannot be read
const page = await client.fetchPageData('https://www.skool.com/my-community/-/members');
// { ok: true, data, finalUrl } | { ok: false, kind: 'no_session' | 'blocked' | 'network' | 'http_error' | 'no_next_data', detail }

await client.close();
```

## Environment Variables

| Variable | Description |
|----------|-------------|
| `SKOOL_EMAIL` | Default email for login |
| `SKOOL_PASSWORD` | Default password |
| `SKOOL_GROUP` | Default group slug |
| `SKOOL_CLI_HEADLESS` | `false` for visible browser |
| `SKOOL_CLI_DATA_DIR` | Data directory (default: `~/.skool-cli/`) |
| `SKOOL_CLI_TIMEOUT` | Timeout in ms (default: 30000) |
| `SKOOL_TELEGRAM_BOT_TOKEN` | Telegram bot token (alternative to --setup-telegram; not visible to a LaunchAgent) |
| `SKOOL_TELEGRAM_CHAT_ID` | Telegram chat ID (alternative to --setup-telegram) |
| `SKOOL_WATCH_LANG` | Default language of watcher alerts: `es` or `en` (default `en`) |
| `SKOOL_MCP_READ_ONLY` | `1`: the MCP server registers only tools that read (same as `--read-only`) |
| `SKOOL_MCP_ALLOW_REPLY` | `1`: with read-only, also register `skool_reply` (same as `--allow-reply`) |

## Use as Claude Code Skill

```bash
mkdir -p .claude/skills/skool-cli
curl -o .claude/skills/skool-cli/SKILL.md https://raw.githubusercontent.com/unikprompt/skool-cli/main/skill/SKILL.md
```

## Use as MCP Server

```json
{
  "mcpServers": {
    "skool": {
      "command": "npx",
      "args": ["-y", "-p", "skool-cli", "skool-mcp-server", "--read-only"]
    }
  }
}
```

| Mode | Tools |
|------|-------|
| `skool-mcp-server --read-only` | Only tools that read (inbox, conversations, reply preview, lists). **Writing tools do not exist**, so they cannot be called by mistake |
| `skool-mcp-server --read-only --allow-reply` | The same, plus `skool_reply` (publish one comment). Nothing else that writes |
| `skool-mcp-server` | Every tool, including create, edit and delete |

Also `SKOOL_MCP_READ_ONLY=1` and `SKOOL_MCP_ALLOW_REPLY=1`. Inbox tools: `skool_inbox`, `skool_inbox_done`, `skool_thread`, `skool_reply_preview` and `skool_reply`. `skool_reply` requires the `confirm` value returned by `skool_reply_preview` for the same text and place, so what is published is what was previewed.

## Learn More

- [LinkedIn](https://www.linkedin.com/in/mario-perez-edwards/) - Mario Perez Edwards
- [X @mperedwa](https://x.com/mperedwa) - Updates and builds
- [Skool: Operadores Aumentados](https://skool.com/operadores-aumentados) - Premium community
- [UNIKPROMPT](https://unikprompt.com) - More tools and resources

## License

MIT
