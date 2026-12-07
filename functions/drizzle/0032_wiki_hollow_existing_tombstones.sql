-- Wiki deletion propagation (#955 Part 2): hollow every existing server tombstone.
--
-- DESTRUCTIVE, one-time backfill. Blanks the text, tags, source reference and embedding
-- of every soft-deleted wiki fact and task already in Cloud SQL, so no deleted memory
-- keeps its content server-side (owner-ratified direction in #955, 2026-11-17). Going
-- forward wikiSync hollows tombstones on write; this covers rows stored before that.
--
-- Not reversible: run with the automatic pre-backup (`npm run deploy:migrations`) and
-- only with explicit go-ahead. Idempotent: re-running matches no further rows.
--
-- Independent of 0031 at the SQL level, but operationally it runs last: after 0031, both
-- deploys (functions, cloud-agent) and their verification, per the spec's rollout order.
--
-- Spec: docs/superpowers/specs/2026-12-07-wiki-deletion-propagation-design.md

UPDATE llm_wiki_entries
SET title = '', body = '', tags = '[]'::jsonb, source_ref = NULL, source_hash = NULL,
    embedding = NULL
WHERE deleted_at IS NOT NULL
  AND (title <> '' OR body <> '' OR tags <> '[]'::jsonb OR source_ref IS NOT NULL
       OR source_hash IS NOT NULL OR embedding IS NOT NULL);

UPDATE llm_wiki_tasks
SET description = ''
WHERE deleted_at IS NOT NULL
  AND description <> '';
