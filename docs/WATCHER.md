# Group watcher: developer notes

Notes for whoever (person or coding agent) works on `skool watch` next.
User-facing documentation is in the README ("Watch a Group").

## What it does

`skool watch` reads a group's member list and pending requests on a schedule
and alerts via Telegram about new requests, joins, departures and tier
changes, plus its own failures. It is strictly read-only against Skool.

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

1. **Read-only.** The watcher issues GETs to `/{group}/-/members...` and
   `api2.skool.com/self`, nothing else. Tests assert it.
2. **Departures need proof.** A member is removed only after being absent from
   `confirmPasses` (default 2) reads that are `complete`. `complete` means: no
   page failed, the end of the list was proven (empty page, or a declared total
   that matches), and not fewer members than Skool declares.
3. **Never baseline from a partial read**, and never treat "no `users` array"
   as "zero members". A page that is not the members list is a problem
   (`session_expired`, `no_access`, `structure_changed`), not an empty group.
4. **"Empty" is a valid state.** Baselines are explicit timestamps
   (`membersBaselinedAt`, `pendingBaselinedAt`), never inferred from an empty
   list. This was the 2.2.x bug that swallowed the first pending request.
5. **Snapshot and alerts are saved together, before sending.** Events become
   outbox messages in the same atomic write as the state that produced them;
   a message leaves the outbox only after Telegram accepts it.
6. **A damaged state file is an error, not a reset.** `loadState` falls back to
   `.bak`, then throws `CorruptStateError`. Only `--rebaseline` starts over.
7. **Never guess a tier.** `tier` is null unless a `TierConfig` field is set.
8. **No personal data in logs, doctor output or test fixtures.** Logs carry
   counts and event types. `probeUsers` returns paths and shapes, never values.
   Fixture people are invented.
9. **`buildSnapshot` is a contract** (`schemaVersion`). Add fields; do not
   rename or remove without bumping the version.

## Not verified against the live site

Written without access to skool.com. These are assumptions that
`skool watch-doctor` reports on, and that a real run should confirm:

- Pagination uses `?p=N`. If Skool ignores it, the walk sees a repeated page;
  without a declared total that yields `pagination` (incomplete), which
  disables departures and raises an alert rather than producing false ones.
- The member total is looked for under `totalUsers`, `totalMembers`, `total`,
  `usersTotal`, `numMembers` in `pageProps` (see `TOTAL_FIELDS`). It is only
  used as a veto (fewer read than declared = incomplete), never to stop early.
- The pending tab is tried as `?tab=pending` then `?t=pending`
  (`PENDING_VARIANTS`). A variant whose first page is made of current members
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
  Telegram down, damaged state, lock.
- `tests/watch-cli.test.ts`: the real command with `fetch` stubbed.

Running against a real group needs the owner's say-so in that session, and
results are reported as counts.
