# Group watcher: developer notes

Notes for whoever (person or coding agent) works on `skool watch` next.
User-facing documentation is in the README ("Watch a Group").

## What it does

`skool watch` reads a group's member list and pending requests on a schedule
and alerts via Telegram about new requests, joins, departures and tier
changes, plus its own failures. It only reads from Skool and alerts.

## Layout

| File | Role | I/O |
|---|---|---|
| `src/core/page-fetch.ts` | Classifies a raw HTTP response (ok, firewall, no payload). Reads session expiry from the saved auth state. | none |
| `src/core/skool-pages.ts` | Parses the members page `__NEXT_DATA__`, maps users, resolves tiers, structure probe. | none |
| `src/core/group-reader.ts` | Walks every page of the member list and of the pending tab; decides whether a read is COMPLETE. | injected `PageFetcher` |
| `src/core/watch-engine.ts` | `applyPass(state, reads) -> state + events`. All alert decisions. `buildSnapshot` is the public JSON contract. | none |
| `src/core/watch-messages.ts` | Telegram texts (es/en), packing into messages. | none |
| `src/core/watch-state.ts` | State file per group, atomic save, backup, lock. | disk |
| `src/core/watch-runner.ts` | One pass end to end: lock, load, flush outbox, read, decide, save, flush. | injected |
| `src/core/launchd.ts` | LaunchAgent plist text. | none |
| `src/commands/watch*.ts` | CLI: `watch`, `watch-status`, `watch-doctor`, `watch-service`, and the legacy `watch-members` / `watch-pending`. | real |

Network access happens only in `SkoolApi.fetchPageData` / `checkSessionStatus`
and `sendTelegramMessage`; everything else takes them as parameters.

## Invariants (do not break these)

1. **Reads and alerts, nothing else.** The watcher's own requests are GETs to
   `/{group}/-/members...` and `api2.skool.com/self`. Tests assert it. One
   exception to "its own requests": when a page read comes back as a firewall
   challenge (`blocked`, and only then), `refreshWafToken` opens Skool's home
   page in headless Chromium, where Skool's own scripts run as in any visit.
   No watcher code clicks, types or submits there. Requests are not filtered
   in that browser, because the AWS WAF challenge itself needs to POST.
2. **Departures need proof.** A member is removed only after being absent from
   `confirmPasses` (default 2) reads that are `complete`, the first and last
   at least `confirmMinMinutes` (3) apart. `complete` means: no page failed
   and the end of the list was proven. Proof of the end is one of: a member
   total equal to the count read; or an empty page (when there is no total,
   the empty page is fetched a second time). A repeated page or a 404 only
   counts when a member-count field (`VOUCHING_TOTAL_FIELDS`, not a generic
   `total`) equals the count read. A declared total larger than the count
   read always vetoes. The same rule, softer, applies to pending requests:
   one is forgotten after `confirmPasses` reads without it.
3. **Never baseline from a partial read**, and never treat "no `users` array"
   as "zero members". A page that is not the members list is a problem
   (`session_expired`, `no_access`, `structure_changed`), not an empty group.
4. **"Empty" is a valid state.** Baselines are explicit timestamps
   (`membersBaselinedAt`, `pendingBaselinedAt`), never inferred from an empty
   list. This was the 2.2.x bug that swallowed the first pending request.
5. **Snapshot and alerts are saved together, before sending.** Events become
   outbox messages in the same atomic write as the state that produced them;
   a message leaves the outbox only after Telegram accepts it. If a save
   fails (`StateSaveError`) the pass stops: sending without recording would
   repeat alerts forever. Without Telegram, messages stay queued unless a
   person is at a terminal (`printWhenNoTelegram`).
6. **A damaged state file is an error, not a reset.** `loadState` falls back to
   `.bak`, then throws `CorruptStateError`. Only `--rebaseline` starts over.
7. **Never guess a tier.** `tier` is null unless a `TierConfig` field is set.
8. **No personal data in logs, doctor output or test fixtures.** Logs carry
   counts and event types. `probeUsers` returns paths and shapes, never values.
   Fixture people are invented.
9. **`buildSnapshot` is a contract** (`schemaVersion`). Add fields; do not
   rename or remove without bumping the version.
10. **No silent failure.** Whatever stops a pass from running normally must
    reach the user. Failures the state file can record go through
    `ChannelHealth` (threshold, reminders, recovery). Failures it cannot
    record (damaged state, save error, bad option or config file, crash,
    hung pass) go through `sendDirectAlert`: straight to Telegram, at most
    every 6 hours per kind, remembered in a marker file next to the state.
    The one thing nothing can report is launchd being unable to start the
    program at all (node or the CLI moved): `watch-service status` and
    `watch-doctor` check those paths, and the daily summary is the heartbeat.
11. **Pending-only mode never consumes member events.** `watch-pending` reads
    the member list (to recognise the pending tab and for health) but passes
    `membersHealthOnly`, so a full watcher on the same state still announces
    every join and departure.

## Not verified against the live site

Written without access to skool.com. These are assumptions that
`skool watch-doctor` reports on, and that a real run should confirm:

- Pagination uses `?p=N`. If Skool ignores it, the walk sees a repeated page;
  unless a member total equals the count read, that yields `pagination`
  (incomplete), which disables departures and raises an alert rather than
  producing false ones.
- The member total is looked for under `totalUsers`, `totalMembers`, `total`,
  `usersTotal`, `numMembers` in `pageProps` (see `TOTAL_FIELDS`). Any of them
  can veto (fewer read than declared = incomplete); only the specific ones
  can vouch for the end of the list, and only by exact equality.
- The pending tab is tried as `?tab=pending` then `?t=pending`
  (`PENDING_VARIANTS`). A variant whose first page is half or more current members
  counts as ignored. An EMPTY answer cannot be told apart from "this variant
  is silently wrong": confirm once with a real request.
- Membership answers are read from `member.metadata.answers` or `.survey`.
- Join date is `member.approvedAt` falling back to `member.createdAt`.
- The tier field is unknown. There is no built-in detection, on purpose:
  run `watch-doctor --probe`, then configure `~/.skool-cli/watch/<group>.config.json`.
  If a field is confirmed for all groups, it can become a default in
  `extractTier`, with a fixture and a test.

## Testing

`npm test`. The fake site is `tests/helpers/fake-skool.ts`: it serves real
HTML with a `__NEXT_DATA__` payload and can simulate pagination styles, an
expired session, the firewall, an outage and a redesigned page.

- `tests/group-reader.test.ts`: completeness rules, pending tab detection.
- `tests/watch-engine.test.ts`: every alert rule.
- `tests/watch-runner.test.ts`: end to end with the real state file, restarts,
  Telegram down or refusing, unsaveable or damaged state, lock, direct alerts.
- `tests/watch-cli.test.ts`: the real command with `fetch` stubbed (cookies
  only go to Skool, browser only on a firewall challenge, config errors).
- `tests/watch-misc.test.ts`: messages, LaunchAgent, lock, state file.

Running against a real group needs the owner's say-so in that session, and
results are reported as counts.
