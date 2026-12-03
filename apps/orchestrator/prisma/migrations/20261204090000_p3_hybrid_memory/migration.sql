-- D-251: memory v2. Additive, and runs on stock postgres:16-alpine.

-- pg_trgm ships with Postgres and is a trusted extension, so the database
-- owner can create it without a superuser. It supplies `word_similarity`, the
-- fuzzy half of memory search: typos, and a word inside a compound
-- ("Datenbankmigration") that no stemmer reaches.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Memory search calls pg_trgm through these two wrappers, created in THIS
-- schema. An extension is installed once per database, in whichever schema
-- created it first or wherever a host puts it (Supabase uses `extensions`),
-- so the line above may have found it somewhere this schema's search path
-- does not reach, and an unqualified `word_similarity` would then not exist.
-- The wrappers name the extension's schema, whatever it is.
DO $$
DECLARE
  trgm_schema text;
BEGIN
  SELECT n.nspname INTO trgm_schema
  FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'pg_trgm';
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION memory_word_similarity(query text, body text) RETURNS real '
      'LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS %L',
    format('SELECT %I.word_similarity(query, body)', trgm_schema));
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION memory_similarity(a text, b text) RETURNS real '
      'LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS %L',
    format('SELECT %I.similarity(a, b)', trgm_schema));
END
$$;

-- The multilingual half: a 'simple' configuration neither stems nor drops
-- English stopwords, so a name that is also an English word ("Will") and text
-- in other languages match as written.
--
-- Hand-written, like Memory_text_fts_idx: an expression index has no Prisma
-- spelling, so the drift guard cannot see it, and the query must repeat this
-- expression exactly for Postgres to use it. memory-schema.integration.test.ts
-- asserts it exists.
CREATE INDEX "Memory_text_simple_fts_idx" ON "Memory" USING GIN (to_tsvector('simple', "text"));

-- The distillation window follows the message sequence instead of createdAt.
ALTER TABLE "MemoryDistillation" ADD COLUMN "throughSequence" INTEGER;

-- An existing watermark carries over at the sequence of the message it names,
-- so no bot re-reads or skips anything on upgrade.
UPDATE "MemoryDistillation" d
SET "throughSequence" = m."sequence"
FROM "Message" m
WHERE m."id" = d."throughMessageId";
