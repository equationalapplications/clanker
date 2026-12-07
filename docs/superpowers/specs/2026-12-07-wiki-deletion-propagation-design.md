# Wiki deletion propagation (#955 Part 2): design

Status: Implemented on `fix/wiki-deletion-propagation` (2026-12-07); not merged, migrations not
applied. Size: medium. Depends on #992 (core-llm-wiki 9.23.0), which ships
`exportDump(ids, { includeForgotten })` and `events.forgotten_at`. #991 must land first to
unblock staging CI.

## Intent

When a user deletes a memory, it must stay deleted on every device and in the cloud copy, and
its text must stop existing in Cloud SQL. Today a deletion never leaves the device, and the
deleted memory comes back by itself a few days later.

## The defect (verified 2026-12-07)

Repro against the real core (`__tests__/wikiSyncResurrection.test.ts`, in-memory SQLite):

1. The Memory screen's delete calls `forget({ entryId | taskId })`. Core soft-deletes the row
   (`deleted_at` and `updated_at` both set). In 9.x, `forget({ eventId })` sets
   `events.forgotten_at`.
2. Both sync paths export with `wiki.exportDump([id])` (`src/machines/wikiMachine.ts` sync
   actor, `src/machines/liveVoiceMachine.ts` live-memory flush). With no options, core excludes
   soft-deleted facts and tasks and forgotten events. **The tombstone is never uploaded.** Cloud
   SQL keeps the live row, full text and embedding included.
3. `pruneRetainSoftDeletedFor: 3` hard-deletes the tombstone after 3 days.
4. The next sync's `fetchMergedDump` returns the cloud's live row. `importDump({ merge: true })`
   finds no local row and inserts it live. **The memory is back.** Core's tombstone-wins rule
   only holds while the local tombstone exists.

A second, related path: the device prunes events after 14 days (`pruneEventsAfter: 14`), but
`fetchMergedDump` returns events up to 30 days old (`WIKI_EVENTS_RETENTION_MS`). Every pruned
event between 14 and 30 days old is re-imported on each sync (verified: it comes back with its
original `created_at`). When the device has a librarian watermark past the event, core
≥8.2.0's import stamp planner re-dates such an event to `now` (`behind_watermark`), and the
librarian would read it again. This was not reproduced, because it needs a seeded watermark.

## Goals

- A delete or forget on one device reaches Cloud SQL on that device's next sync, and from
  there every other device, and is never undone by a later sync.
- Cloud SQL holds no text for a deleted fact, task or forgotten event: tombstones are
  **hollow** (id, owner, timestamps, nothing else).
- Pruned events stay pruned.
- Old app builds keep syncing safely during the rollout.

## Non-goals (rest of #955, separate changes)

- The 30-day purge of server tombstones (scheduled function, retention number). See §8.
- Delete copy ("permanently removed"), the local-store wipe on account deletion, OS-backup
  exclusion, the published events-retention window, and the `llm_wiki_meta` rename.
- Mirroring `source_pointer` / `derived_events` / `prior_valid_to` / temporal / `okf_*` to
  Cloud SQL (the known replace-on-import loss stays as on 8.x).

## Design

### 1. Client: upload tombstones, hollowed

New `src/services/wikiSyncPayload.ts`, used by both sync paths (which today each hand-roll the
same mapping):

- `toCloudBundle(local, cloudId)`: re-keys `entity_id`, applies the existing source-type mapping,
  and **hollows** every tombstone before it leaves the device:
  - fact with `deleted_at != null` → `title: ''`, `body: ''`, `tags: []`, `source_ref: null`,
    `source_hash: null`
  - task with `deleted_at != null` → `description: ''`
  - event with `forgotten_at != null` → `summary: ''`
- `fromCloudBundle(cloud, localId, now)`: re-keys, maps source types back, and **drops events
  older than the local event retention** (`now - pruneEventsAfter days`, exported from
  `wikiService.ts` as `WIKI_PRUNE_EVENTS_AFTER_DAYS` so the config and the filter cannot drift).

Both sync paths export with `exportDump([id], { includeForgotten: true })`.

Hollowing on the device as well as on the server means the text never travels for a delete. The
server hollows again (§3) as the authority, which also covers older clients.

The server's `remoteDump` brings the hollow tombstone back. Core applies a dump tombstone even
when the local row is newer, so the device's own soft-deleted copy is hollowed before its
3-day prune.

### 2. Request capability

`wikiSync` request gains `capabilities?: { forgottenEvents?: boolean }`, sent as `true` by the new
client. Only capable clients receive forgotten events in `remoteDump`. An older client (core
8.0.2 ignores `forgotten_at`) would otherwise insert a hollow event as a live, empty one.
Hollow fact and task tombstones are safe for every client version, because old clients apply
tombstones already.

### 3. Server (`functions/src/wikiSync.ts`)

- **Validation:** `forgotten_at` on events is optional, a finite integer or null. **Caps count
  live and deleted rows separately.** Uploading tombstones must not push an entity that sits
  near a cap into a rejected sync:
  - facts: 500 live + 500 deleted
  - tasks: 200 live + 200 deleted
  - events: 500 live + 500 forgotten
- **Hollow on write:** before the upsert, `hollowDeletedForStorage(bundle)` (pure, unit-tested)
  blanks the same fields as §1, both in the handler and inside `upsertWikiData` (so no caller can
  store tombstone text). Tombstone facts then get `embedding = NULL` through a targeted raw
  `UPDATE` in the same transaction (the functions schema mirror does not declare the pgvector
  column).
- **Tombstone wins (matches core rule 13):** the fact and task upsert `WHERE` becomes
  `excluded.updated_at > t.updated_at AND (t.deleted_at IS NULL OR excluded.deleted_at IS NOT NULL)`.
  A live row from a stale device can no longer revive a server tombstone.
- **Events:** the insert carries `forgotten_at`. On conflict:
  `forgotten_at = COALESCE(llm_wiki_events.forgotten_at, excluded.forgotten_at)` (first forget
  wins, never cleared), and `summary = ''` when the merged `forgotten_at` is not null.
  Otherwise the summary is kept (events are immutable).
- **fetchMergedDump:** selects `forgotten_at`. It returns forgotten events only to
  `forgottenEvents` clients and filters them out (`forgotten_at IS NULL`) for everyone else.

### 4. Schema and migrations (Cloud SQL)

- `0031_wiki_events_forgotten_at.sql` (additive): `ALTER TABLE llm_wiki_events ADD COLUMN IF NOT
EXISTS forgotten_at bigint;`, mirrored in both `functions/src/db/schema.ts` and
  `cloud-agent/src/db/schema.ts`.
- `0032_wiki_hollow_existing_tombstones.sql` (**destructive, one-time backfill**): blanks text,
  tags, source and embedding on every existing `llm_wiki_entries` / `llm_wiki_tasks` row with
  `deleted_at IS NOT NULL`. This is #955's owner-ratified direction; it runs with the automatic
  pre-backup and needs explicit go-ahead at apply time.

**Ordering (the 0001/0030 incident class, `docs/db-migrations.md`):** Drizzle names every column
of `schema.ts` in inserts and bare selects. **0031 must be applied to clanker-prod before
`functions` or `cloud-agent` deploys this code** (cloud-agent inserts `llm_wiki_events` rows).
Verify with `information_schema.columns`, not the runner's exit code.

### 5. Rollout

1. Apply 0031 to prod and verify it.
2. Deploy `functions` (`wikiSync`) and redeploy `cloud-agent` (schema mirror only), then check
   Cloud Run traffic landed on the new revision. Old clients are unaffected: they send no
   tombstones and receive no forgotten events.
3. Apply 0032 (backfill), with explicit go-ahead.
4. Ship the client by OTA (JS-only; runtimeVersion unchanged). From then on, deletes propagate.

Deletes made before the client update stay lost: their tombstones were never uploaded and may
already be pruned. Facts deleted in the last 3 days still upload on the first new sync.

### 6. Tests

- Root, real core on in-memory SQLite (`wikiSyncResurrection.test.ts`):
  - forget → `toCloudBundle(exportDump(…, { includeForgotten: true }))` carries a hollow
    tombstone (fact, task, event)
  - a server that applies §3 rules, followed by a local prune and a merge of its `remoteDump`,
    leaves the item deleted
  - a stale live cloud row cannot revive it
  - a 20-day-old event in `remoteDump` is dropped by `fromCloudBundle`
- Root unit: `toCloudBundle` / `fromCloudBundle` (hollowing, re-keying, event window boundary).
- functions unit: `forgotten_at` validation, split caps, `hollowDeletedForStorage`, capability
  filter, and that `capabilities` reaches `fetchMergedDump`.
- Local Postgres (`npm run migrate:dev`): 0031/0032 apply idempotently. Upsert SQL checked:
  tombstone-wins, first-forget-wins, summary blanking.

## 7. Open questions

1. **Purge timing vs offline devices (§8):** once a server tombstone is purged, a device offline
   for longer than the window that still holds the live row re-uploads it, and every other
   device gets it back. Options: (a) purge at 30 days and accept this; (b) keep hollow tombstones
   (no content) indefinitely; (c) purge at 30 days and have the server reject uploads of ids it
   purged (needs an id-only ledger). Recommendation: **(b)**. The tombstone holds no user text,
   so the erasure goal is met, and resurrection is impossible.
2. Should the server also drop events older than 30 days at rest (today it only filters them
   on read)? This belongs with the purge job.

## 8. Follow-up: purge job (not in this change)

A scheduled function (same shape as `functions/src/imageRetention.ts`) that deletes events past
the published retention, plus, per open question 1, tombstones past the window.
