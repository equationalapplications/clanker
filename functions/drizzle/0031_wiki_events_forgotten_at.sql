-- Wiki deletion propagation (#955 Part 2): server-side forget marker for events.
--
-- core-llm-wiki 9.x marks a forgotten event with `events.forgotten_at` on the device.
-- wikiSync now uploads forgotten events (hollow: blank summary) and keeps the first
-- forget forever (`COALESCE`-style: set once, never cleared). Forgotten events are
-- returned only to clients that declare `capabilities.forgottenEvents`.
--
-- Nullable and additive; existing rows are correctly NULL (not forgotten). Forward-only
-- runner: rollback is a new migration dropping the column.
--
-- ORDERING: apply to clanker-prod BEFORE deploying functions or cloud-agent with the
-- schema.ts change. Drizzle names every schema column in inserts and bare selects, so
-- code ahead of this column fails with 42703 (docs/db-migrations.md, incidents 1 and 30).
--
-- Spec: docs/superpowers/specs/2026-12-07-wiki-deletion-propagation-design.md

ALTER TABLE llm_wiki_events ADD COLUMN IF NOT EXISTS forgotten_at bigint;
