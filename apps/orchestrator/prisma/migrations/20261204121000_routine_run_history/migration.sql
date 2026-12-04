CREATE TYPE "RoutineRunSource" AS ENUM ('MANUAL', 'SCHEDULED', 'UNKNOWN');

CREATE TABLE "RoutineRun" (
    "routineId" TEXT NOT NULL REFERENCES "Routine"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "jobId" TEXT NOT NULL,
    "source" "RoutineRunSource" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "status" "RunStatus" NOT NULL,
    "messageId" TEXT REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "silent" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "RoutineRun_pkey" PRIMARY KEY ("routineId", "jobId")
);

CREATE INDEX "RoutineRun_routineId_startedAt_idx" ON "RoutineRun"("routineId", "startedAt");
CREATE INDEX "RoutineRun_messageId_idx" ON "RoutineRun"("messageId");
