-- A server the user added by URL no longer grades its own tools as reads
-- (`isReadOnlyTool` with `trusted: false`). Tools listed before this change
-- carry the old verdict until their next refresh; this brings them in line
-- now, so the first call after the upgrade asks rather than the first call
-- after a relisting. Data only: no schema change.
UPDATE "McpTool" AS t
SET "readOnly" = false
FROM "McpServer" AS s
WHERE t."serverId" = s."id"
  AND s."isPrivate" = true
  AND t."source" = 'REMOTE'
  AND t."readOnly" = true;
