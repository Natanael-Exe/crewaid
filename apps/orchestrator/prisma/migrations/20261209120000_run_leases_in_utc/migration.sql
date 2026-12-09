-- Connections now read and write times in UTC. On a server set to a zone ahead
-- of UTC, a run caught by this upgrade holds a lease written in that zone, which
-- would look live for hours and keep its bot busy. A lease lasts seconds, so any
-- that ends later than that is one of these: end it, and recovery takes the run.
UPDATE "AgentTurn"
SET "leaseExpiresAt" = clock_timestamp() AT TIME ZONE 'UTC'
WHERE "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') + interval '10 minutes';
