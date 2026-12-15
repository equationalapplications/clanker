# Database Migrations

Covers both the production Cloud SQL flow and the local docker-compose Postgres flow, and how to record a new migration correctly in each.

## Architecture

- ORM: Drizzle ORM (TypeScript)
- Schema: `functions/src/db/schema.ts`
- Migration SQL files: `functions/drizzle/`
- Drizzle config: `functions/drizzle.config.ts`

There are two independent Postgres targets, each with its own migration runner:

| Target                        | Runner                                                                                | Tracking                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Production Cloud SQL          | `functions/scripts/migrate.mjs` (via `npm run migrate` / `npm run deploy:migrations`) | `schema_migrations` table (created automatically; baselined 2026-08-01) |
| Local docker-compose Postgres | `functions/scripts/migrate-dev.mjs` (via `npm run migrate:dev`)                       | `dev_migrations` table (dev-only, created automatically)                |

Both runners apply the same SQL files from `functions/drizzle/`, in the order declared by
`functions/scripts/migrationOrder.mjs` (`MIGRATION_ORDER`) — the single source of truth both
runners import.

Because applied files are now recorded, the production runner will:

- **skip** any migration already recorded as applied, so re-running a deploy is safe;
- **refuse** a migration whose predecessors in `MIGRATION_ORDER` are unapplied (override with `ALLOW_OUT_OF_ORDER=1`);
- **refuse** a file absent from `MIGRATION_ORDER` (override with `ALLOW_UNTRACKED=1`).

> **Important:** verify `CLOUD_SQL_CONNECTION_NAME` points to the intended instance before applying migrations.
>
> **Journal desync:** `functions/drizzle/meta/_journal.json` is stuck at `0011_credits_redesign`, but hand-written migration files `0012`–`0018`+ already exist on disk. **Do not run `npx drizzle-kit generate`** — it will assign a conflicting number/tag against the stale journal. See "Workflow for Schema Changes" below.

### Incident: unapplied `0001` broke all signups (2026-07-20 → 2026-08-01)

Production ran with **no** migration tracking until 2026-08-01; the "Applied Migrations" table
below was the only record, and it was wrong in both directions — it claimed `0001` had been
applied (it had not) and claimed `0014` had not (it had).

`0001_credit_transactions_idempotency.sql` creates the partial unique index
`credit_transactions_idempotency_idx`. It had never been applied to `clanker-prod`. This was
harmless until `0021` (commit `83884a3b`, 2026-07-20) rewrote `handle_new_user()` to guard its
signup grant with `ON CONFLICT (user_id, reason, reference_id) WHERE reference_id IS NOT NULL`,
which requires that index as its arbiter. From then on **every new signup** aborted with
Postgres `42P10` ("no unique or exclusion constraint matching the ON CONFLICT specification"),
rolling back the `users` insert and surfacing as a generic `exchangeToken` "Failed to bootstrap
user". Zero users were created for 12 days. Affected accounts exist in Firebase Auth with no
Cloud SQL row; they self-heal on next sign-in.

Fixed by applying `0001`, then introducing the `schema_migrations` table and the ordering guard
above so a migration can no longer be applied on top of missing predecessors.

---

## Production: Applied Migrations

**The `schema_migrations` table in production is now the source of truth**, not this table.
Query it directly rather than trusting the list below:

```sql
SELECT filename, applied_at FROM schema_migrations ORDER BY id;
```

This table is kept as a human-readable changelog of what each migration does. It is no longer
load-bearing, and was demonstrably unreliable while it was (see the incident note above).

| #       | File                                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| initial | `0000_dazzling_kid_colt.sql`                       | Initial schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 1       | `0001_credit_transactions_idempotency.sql`         | Idempotency index. **Not actually applied until 2026-08-01** despite this table long claiming otherwise — see incident note above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2       | `0002_users_timestamps_not_null.sql`               | NOT NULL constraints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 3       | `0003_character_voice.sql`                         | `characters.voice` (applied manually, not in Drizzle journal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 4       | `0004_wiki_memory.sql`                             | Wiki memory tables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 5       | `0004_lame_gwen_stacy.sql`                         | `source_hash`/`source_ref`, updated constraint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 6       | `0005_subscriptions_document_counter.sql`          | Document counter columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 7       | `0006_partial_source_hash_index.sql`               | Partial index                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 8       | `0007_source_ref_idx.sql`                          | Index on source_ref                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 9       | `0008_wiki_memory_v2.sql`                          | LLM wiki tables + `characters.save_to_cloud`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 10      | `0009_odd_sandman.sql`                             | LLM wiki columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 11      | `0010_fix_source_type_check.sql`                   | Fix CHECK constraint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 12      | `0011_credits_redesign.sql`                        | Credit transactions redesign                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 13      | `0012_update_handle_new_user_trigger.sql`          | Update signup credit trigger                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 14      | `0013_cloud_agent_tasks.sql`                       | Cloud agent task tracking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 15      | `0015_organizations.sql`                           | `organizations`/`organization_members` tables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 16      | `0016_llm_wiki_graph.sql`                          | `llm_wiki_edges`/`llm_wiki_ontology` tables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 17      | `0017_expo_push_token.sql`                         | `users.expo_push_token` column for Expo Push (bridge Phase 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 18      | `0018_billing_hardening.sql`                       | `subscriptions.subscription_provider`/`cancel_at_period_end`, `processed_stripe_events` dedupe table, unique `stripe_customer_id` index                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 19      | `0019_character_voice_default_fix.sql`             | Fix `characters.voice` default/backfill off stale `Umbriel` value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 20      | `0020_credit_power_scale.sql`                      | Inflate `credit_transactions`/`subscriptions` credit balances ×100 for Power unit rename                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 21      | `0021_fix_handle_new_user_trigger_power_scale.sql` | Fix `handle_new_user()` trigger still hardcoding 50 (missed by 0020, which only updated existing rows) — new signups now get 5,000                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 22      | `0022_character_images.sql`                        | `character_images` table + `characters.active_image_id` for the image pipeline refactor (PR #580)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 23      | `0023_character_images_chat.sql`                   | `character_images.message_id` for chat photo uploads (Phase 2 vision/chat-uploads)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 24      | `0024_credit_spend_events.sql`                     | Append-only `credit_spend_events` attribution ledger (issue #375; PR #623). Applied to prod 2026-08-22 with pre-backup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 25      | `0025_drop_characters_avatar.sql`                  | Drop `characters.avatar` rollback-net column (Phase 1 OTA cycle elapsed; readers migrated in the same PR). Applied to prod 2026-08-25 with pre-backup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 26      | `0026_scheduled_wakeups.sql`                       | `scheduled_wakeups` table for the proactive character scheduler Phase 1 (PR #700). FK-cascade on `characters`/`users`, status CHECK, three named indexes plus unique `run_key`. Applied to prod 2026-09-08 with pre-backup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 27      | `0027_scheduled_wakeups_running_status.sql`        | Adds `'running'` to the `scheduled_wakeups` status CHECK and a partial index on `claimed_at WHERE resolved_at IS NULL` for the stale-claim reaper (PR #700). Requires `0026`. Applied to prod 2026-09-08 with pre-backup (same run as `0026`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 28      | `0028_scheduled_wakeups_delivery_mode.sql`         | Promotes the delivery mode out of the free-text `outcome` into `scheduled_wakeups.delivery_mode` (effective, post-clamp) and `chosen_delivery_mode` (model's pre-clamp choice) — two columns, since the chosen distribution is what the rollout gate tunes caps against. Backfills both from `outcome` under `IS NULL` guards (re-runnable) and adds `scheduled_wakeups_character_delivery_idx`. Scheduler Phase 2 (PR #702). Requires `0026`. Applied to prod 2026-09-09 with pre-backup                                                                                                                                                                                                                                                                                                                    |
| 29      | `0029_messages_read_at.sql`                        | `messages.read_at` (nullable `timestamptz`) for server-authoritative read state — `proactiveWakeupGuardrails` gates pushes on `unreadProactiveCount === 0`, which the sweeper must evaluate with no device in the loop. Partial index `messages_character_unread_idx WHERE read_at IS NULL`. Scheduler Phase 2 (PR #702). Applied to prod 2026-09-09 with pre-backup (same run as `0028`)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 30      | `0030_users_proactive_push_ready.sql`              | `users.proactive_push_ready` (`boolean NOT NULL DEFAULT false`) — per-user push-readiness capability for the proactive lifecycle-sync (Decision 1). `registerExpoPushToken` writes it explicitly in both directions (true when `capabilities.proactivePush === true`, false otherwise); the gate fires pushes only for capable clients instead of every client that ever registered a token. Additive, idempotent, no backfill required. Scheduler Phase 2 (PR #710). Applied to prod 2026-09-10 with pre-backup — same incident class as #1 above (migration merged but not run before deployed functions started reading the column; `exchangeToken`'s `SELECT ... proactive_push_ready` failed with `42703` and the web auth bootstrap looped on bootstrap→signedOut→USER_FOUND until the column existed) |
| 31      | `0031_wiki_events_forgotten_at.sql`                | `llm_wiki_events.forgotten_at` (nullable `bigint`): server-side forget marker for wiki events (#955 Part 2, deletion propagation). Additive, idempotent. **Apply to prod before deploying `functions` or `cloud-agent` with the `schema.ts` change**: both mirror the column, and Drizzle names it in inserts and bare selects (same incident class as #1 and #30). Not yet applied.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 32      | `0032_wiki_hollow_existing_tombstones.sql`         | **Destructive one-time backfill:** blanks `title`/`body`/`tags`/`source_ref`/`source_hash`/`embedding` on every `llm_wiki_entries` row and `description` on every `llm_wiki_tasks` row with `deleted_at IS NOT NULL` (#955: Cloud SQL keeps no text for deleted memories). Irreversible; run only with explicit go-ahead and the automatic pre-backup. Idempotent; independent of 0031. Not yet applied.                                                                                                                                                                                                                                                                                                                                                                                                     |
| 33      | `0033_pricing_plus_tier_and_trial.sql`             | Pricing update (Dec 2026): widens `plan_tier_check` to allow `monthly_10` (Plus, $9.99 / 15,000 Power) and rewrites `handle_new_user()` so new signups get **2,500** Power (was 5,000); the rest of the free trial is a 250-Power daily claim (`powerOffers` callable, `trial_daily` rows) for the first 10 days. Existing users unchanged. Additive and idempotent. **Apply before selling Plus** (a `monthly_10` grant fails the old check). Functions can deploy first: until applied, new signups still get 5,000 and are simply not trial-eligible. Ordering guard: requires `0031`/`0032` first, or run with `ALLOW_OUT_OF_ORDER=1` since `0032` is a separate destructive backfill. Not yet applied.                                                                                                  |

`0014_pgvector_wiki_embeddings.sql` **is** applied to `clanker-prod` (a 2026-08-01 schema audit
confirmed the `vector` extension, `llm_wiki_entries.embedding`, and the HNSW index
`llm_wiki_entries_embedding_idx` all present). This document previously recorded it as an
unapplied gap; that was incorrect.

### Prerequisites

```bash
gcloud auth application-default login
gcloud auth application-default set-quota-project "${GCP_PROJECT}"
```

### Apply Migrations (production)

1. Set project: `export GCP_PROJECT="your-project-id"`
2. Apply: `cd functions && MIGRATIONS="0019_my_new_migration.sql" npm run deploy:migrations`

`deploy:migrations` (`functions/scripts/deploy-migrations.sh`) fetches the four `CLOUD_SQL_*` secrets from Secret Manager, triggers an on-demand native Cloud SQL backup (`functions/scripts/backup-db.sh`, `gcloud sql backups create`) as a pre-migration safeguard, then runs `functions/scripts/migrate.mjs`. Both scripts are checked into the repo so they resolve `@google-cloud/cloud-sql-connector`/`pg` from `functions/node_modules` — do not copy `migrate.mjs` to `/tmp` or elsewhere outside `functions/`, that breaks module resolution.

On-demand backups are kept until deleted (unlike the 7 automated daily ones). Delete each pre-migration backup within 7 days of verifying its rollout (INTENT.md rule 6): it can hold user text a later migration removes, as with 0032. List them with `gcloud sql backups list --instance=<instance> --filter="type=ON_DEMAND"`.

The backup step can be skipped with `SKIP_BACKUP=true npm run deploy:migrations`, or triggered standalone via `npm run backup:db`. It runs entirely inside Google's infrastructure (no data leaves the cloud boundary, no local bandwidth used) — deliberately not a `pg_dump`-to-laptop approach, which would pull production user data onto local hardware unnecessarily.

To fetch secrets manually instead (e.g. for one-off inspection) or run `migrate.mjs` directly without the wrapper:

```bash
export CLOUD_SQL_CONNECTION_NAME=$(gcloud secrets versions access latest --secret=CLOUD_SQL_CONNECTION_NAME --project="${GCP_PROJECT}")
export CLOUD_SQL_DB_USER=$(gcloud secrets versions access latest --secret=CLOUD_SQL_DB_USER --project="${GCP_PROJECT}")
export CLOUD_SQL_DB_PASS=$(gcloud secrets versions access latest --secret=CLOUD_SQL_DB_PASS --project="${GCP_PROJECT}")
export CLOUD_SQL_DB_NAME=$(gcloud secrets versions access latest --secret=CLOUD_SQL_DB_NAME --project="${GCP_PROJECT}")
cd functions && MIGRATIONS="0019_my_new_migration.sql" npm run migrate
```

---

## Local Dev: docker-compose Postgres

`docker-compose.local.yml` runs a `pgvector/pgvector:pg18` container (`postgres_db`) for the `cloud-agent` service, with `DATABASE_URL=postgres://clanker_dev:local_pass@postgres_db:5432/clanker`. A fresh or wiped volume has **no schema and no seed data** — the cloud-agent's mock-auth flow (`MOCK_FIREBASE_AUTH=true`, uid `local_test_user_123`) will fail with `relation "users" does not exist` or later `"User not found"` until both of the following are run.

> **Keep the major version matched to production** (Cloud SQL `POSTGRES_18`). Local ran `pg15` until 2026-08-01 — two majors behind — so local testing did not faithfully represent prod. Changing the major is not an in-place upgrade; Postgres will refuse to start on a data directory written by an older major. Recreate it:
>
> ```bash
> docker compose -f docker-compose.local.yml rm -sfv postgres_db
> docker compose -f docker-compose.local.yml up -d postgres_db
> cd functions && npm run migrate:dev   # then re-seed, step 2 below
> ```

### 1. Apply schema

```bash
cd functions && npm run migrate:dev
```

This runs `functions/scripts/migrate-dev.mjs` against `postgres://clanker_dev:local_pass@localhost:5432/clanker` (override with `DATABASE_URL`). Unlike production, it tracks applied files in a dev-only `dev_migrations` table, so it's safe to re-run — only pending files are applied.

Useful flags:

- `MIGRATIONS=0016_llm_wiki_graph.sql npm run migrate:dev` — apply one specific file
- `STAMP_MIGRATIONS=0014_pgvector_wiki_embeddings.sql npm run migrate:dev` — mark migrations through a file as applied without running their SQL (e.g. to baseline a DB that `cloud-agent/scripts/seedLocal.ts` already brought partway up to date)

The script refuses to run against a non-localhost `DATABASE_URL` unless `FORCE_MIGRATE_DEV=1` is set — it's a safety rail against pointing dev tooling at production by accident.

### 2. Seed the dev user/character

```bash
docker compose -f docker-compose.local.yml exec cloud-agent npx tsx scripts/seedLocal.ts
```

`cloud-agent/scripts/seedLocal.ts` creates a deterministic test user (`firebase_uid = 'local_test_user_123'`, `id = 11111111-1111-4111-8111-111111111111`) and test character matching the mocked `verifyToken` uid, plus a mock wiki entry. Without this, mock-authenticated requests resolve a uid that has no matching `users` row.

> The cloud-agent's generic dev error message ("Expired Vertex AI credentials are a common cause...") fires on _any_ `agent/run` 500, including missing-schema or missing-seed errors — it is not necessarily a credentials problem. Check `docker compose -f docker-compose.local.yml logs cloud-agent` for the actual Postgres error (e.g. `relation "users" does not exist`, code `42P01`) before assuming ADC/Vertex is the cause.

---

## Workflow for Schema Changes (how to record a new migration)

1. Edit `functions/src/db/schema.ts` to reflect the desired end state.
2. **Do not run `npx drizzle-kit generate`** — the journal (`functions/drizzle/meta/_journal.json`) is stuck at `0011` while on-disk files go past `0018`; generating would produce a conflicting index against the stale journal.
3. Hand-write the migration SQL as a new file at the next sequential index, e.g. `functions/drizzle/0019_my_change.sql`, matching the style of existing migrations (`CREATE TABLE`, `ALTER TABLE ... ADD CONSTRAINT` for FKs, explicit `CREATE INDEX`).
4. Add the new filename to `MIGRATION_ORDER` in `functions/scripts/migrationOrder.mjs` — both runners import it, and both refuse to apply a file that is not listed. Keep it in the order it must run.
5. Add a row to the "Applied Migrations" table above as a changelog entry (`schema_migrations` in production is the actual record).
6. Apply locally first (`cd functions && npm run migrate:dev`) to sanity-check the SQL against a real Postgres instance.
7. Apply to production following "Apply Migrations (production)" above.
8. Commit `schema.ts`, the new migration SQL file, the `MIGRATION_ORDER` update, and the "Applied Migrations" table update together in one PR.

If a migration depends on an object created by an earlier one (an index backing an
`ON CONFLICT`, a column, a constraint), the ordering guard in step 4 is what enforces it — but
state the dependency in a SQL comment too, as `0021` does.

**Destructive migrations vs deployed code:** Drizzle enumerates `schema.ts` columns for bare
`.select()`/`.returning()`, so a currently-deployed functions bundle whose schema still declares
a column fails with Postgres `42703` the moment a migration drops that column — even for
requests that never touch it. Deploy the code revision that stopped reading/writing the column
FIRST, confirm it is live, and only then apply the drop; and do not roll the code back past an
applied destructive migration without re-checking `schema.ts`.

**Additive migrations ahead of deployed code:** the mirror of the rule above. A migration that only
adds tables, columns or indexes is safe to apply before its feature code ships — nothing reads the
new objects until the code is deployed — so applying early is the right order for additive changes.
Two constraints still bind:

- **Apply the whole chain, not one link.** `MIGRATION_ORDER`'s guard refuses a migration whose
  predecessors are unapplied, so a follow-up fix migration cannot go to production without the
  migration that created the table. Set `MIGRATIONS` to the full pending chain
  (`MIGRATIONS="0026_scheduled_wakeups.sql,0027_scheduled_wakeups_running_status.sql"`), not just
  the newest file.
- **A new NOT NULL column with no default is not additive** as far as the currently-deployed bundle
  is concerned — its inserts omit the column and start failing. Add it nullable (or with a default)
  first, backfill, and tighten in a later migration once the writing code is live.

Applying additive migrations for an unmerged PR is a deliberate choice, not a default: the schema
then leads the branch, and reverting the PR leaves the objects behind. Prefer merge-then-apply
unless something (a long backfill, a staged rollout) actually needs the schema early.

**Verify after applying, don't just trust the runner's exit code.** The runner reports what it
executed; it does not assert the resulting shape. For a constraint or index change, read the
result back:

```sql
SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'scheduled_wakeups_status_check';
SELECT indexname FROM pg_indexes WHERE tablename = 'scheduled_wakeups' ORDER BY 1;
```

For a CHECK that widens an enum, the honest test is to insert a row using the new value inside a
transaction and roll it back — that exercises the constraint the way the application will.

Do **not** update `_journal.json` or add Drizzle snapshot files as part of routine schema changes — that's a deliberate, separate re-sync operation, not part of normal migration authoring.
