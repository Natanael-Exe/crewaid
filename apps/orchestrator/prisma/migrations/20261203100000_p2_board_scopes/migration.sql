-- D-250: boards were kept per machine (`sandbox:<id>`) and are now kept per
-- group or per user. Each entry follows its owner to that bot's group board,
-- keeping its owner and staying editable by it; every other entry, and the
-- history, goes to the user's board, which keeps the machine-wide file. The
-- user's board then has history, so its file is never adopted again as
-- ownerless lines.

UPDATE "BoardEntry" e
SET "scopeKey" = 'group:' || b."groupId"
FROM "Bot" b
WHERE e."scopeKey" LIKE 'sandbox:%'
  AND b."id" = e."ownerBotId"
  AND b."userId" = e."userId"
  AND b."groupId" IS NOT NULL;

UPDATE "BoardEntry" SET "scopeKey" = 'user:' || "userId" WHERE "scopeKey" LIKE 'sandbox:%';

UPDATE "BoardRevision" SET "scopeKey" = 'user:' || "userId" WHERE "scopeKey" LIKE 'sandbox:%';
