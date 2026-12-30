-- «حالة واحدة للرحلة»: one stored status every screen reads, and the log of who changed it.
CREATE TYPE "TripStage" AS ENUM ('DRAFT', 'OPEN', 'ON_ROAD', 'EXECUTED', 'CANCELLED');

ALTER TABLE "Trip"
  ADD COLUMN "stage" "TripStage" NOT NULL DEFAULT 'DRAFT',
  ADD COLUMN "stageAt" TIMESTAMP(3),
  ADD COLUMN "stageById" TEXT,
  ADD COLUMN "stageByName" TEXT;

CREATE TABLE "TripStageLog" (
  "id" TEXT NOT NULL,
  "tripId" TEXT NOT NULL,
  "fromStage" "TripStage",
  "toStage" "TripStage" NOT NULL,
  "actorId" TEXT,
  "actorName" TEXT,
  "program" TEXT,
  "screen" TEXT,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TripStageLog_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "TripStageLog" ADD CONSTRAINT "TripStageLog_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "TripStageLog_tripId_createdAt_idx" ON "TripStageLog"("tripId", "createdAt");

-- The rule itself. src/common/utils/trip-stage.util.ts (tripStageOf) says the same in TypeScript; change both together.
CREATE FUNCTION "trip_stage_of"(status "TripStatus", live "TripLiveStatus") RETURNS "TripStage" AS $$
  SELECT CASE
    WHEN status = 'CANCELLED' THEN 'CANCELLED'
    WHEN status = 'DRAFT' THEN 'DRAFT'
    WHEN status = 'COMPLETED' OR live = 'ARRIVED' THEN 'EXECUTED'
    WHEN live IN ('AT_POINT', 'ON_ROAD', 'STOPPED') THEN 'ON_ROAD'
    ELSE 'OPEN'
  END::"TripStage";
$$ LANGUAGE sql IMMUTABLE;

-- Trips that exist already. Done before the trigger, so their stageAt is when it happened, as far as the row knows, not today.
UPDATE "Trip" SET "stage" = "trip_stage_of"("tripStatus", "liveStatus");
UPDATE "Trip" SET "stageAt" = CASE
  WHEN "stage" = 'EXECUTED' THEN COALESCE("liveStatusAt", "executedAt")
  WHEN "stage" = 'ON_ROAD' THEN "liveStatusAt"
END;

-- Who put them there is known only from the crew's updates; the rest is left empty rather than guessed.
UPDATE "Trip" t SET "stageById" = u."actorId", "stageByName" = u."actorName"
FROM (
  SELECT DISTINCT ON ("tripId") "tripId", "actorId", "actorName", "status" FROM "TripStatusUpdate" ORDER BY "tripId", "createdAt" DESC
) u
WHERE u."tripId" = t."id"
  AND ((t."stage" = 'EXECUTED' AND u."status" = 'ARRIVED') OR (t."stage" = 'ON_ROAD' AND u."status" IN ('AT_POINT', 'ON_ROAD', 'STOPPED')));

INSERT INTO "TripStageLog" ("id", "tripId", "toStage", "actorId", "actorName", "note", "createdAt")
SELECT gen_random_uuid()::text, "id", "stage", "stageById", "stageByName", 'الحالة قبل بدء سجل الحالة', COALESCE("stageAt", "createdAt")
FROM "Trip" WHERE "stage" <> 'DRAFT';

-- From here on the database keeps the stage itself, whichever code or script writes the trip.
CREATE FUNCTION "set_trip_stage"() RETURNS trigger AS $$
BEGIN
  NEW."stage" := "trip_stage_of"(NEW."tripStatus", NEW."liveStatus");
  IF TG_OP = 'INSERT' OR NEW."stage" IS DISTINCT FROM OLD."stage" THEN
    NEW."stageAt" := (now() AT TIME ZONE 'UTC');
    -- Whoever wrote it is named right after, in the same transaction (recordTripStage).
    NEW."stageById" := NULL;
    NEW."stageByName" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "trip_stage" BEFORE INSERT OR UPDATE ON "Trip" FOR EACH ROW EXECUTE FUNCTION "set_trip_stage"();

CREATE INDEX "Trip_stage_departureTime_idx" ON "Trip"("stage", "departureTime");
