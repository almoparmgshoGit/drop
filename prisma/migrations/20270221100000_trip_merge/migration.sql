-- «دمج الرحلات»: merges, the trip a merged trip went into, and the merge that moved or made a booking.
CREATE TYPE "TripMergeKind" AS ENUM ('TRIP_ONLY', 'WITH_RETURN', 'KEEP_RETURN');
CREATE TYPE "TripMergeMoney" AS ENUM ('TARGET', 'SOURCE');
CREATE TYPE "TripMergeStatus" AS ENUM ('DONE', 'UNDONE');

CREATE TABLE "TripMerge" (
    "id" TEXT NOT NULL,
    "sourceTripId" TEXT NOT NULL,
    "targetTripId" TEXT NOT NULL,
    "kind" "TripMergeKind" NOT NULL,
    "money" "TripMergeMoney" NOT NULL DEFAULT 'TARGET',
    "status" "TripMergeStatus" NOT NULL DEFAULT 'DONE',
    "parentId" TEXT,
    "familyRows" INTEGER,
    "soloWomanRule" BOOLEAN NOT NULL DEFAULT true,
    "sourceStatus" "TripStatus" NOT NULL,
    "snapshot" JSONB NOT NULL,
    "passengers" INTEGER NOT NULL DEFAULT 0,
    "notify" JSONB,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),
    "undoneById" TEXT,
    "undoneByName" TEXT,
    CONSTRAINT "TripMerge_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TripMerge_sourceTripId_idx" ON "TripMerge"("sourceTripId");
CREATE INDEX "TripMerge_targetTripId_idx" ON "TripMerge"("targetTripId");
CREATE INDEX "TripMerge_parentId_idx" ON "TripMerge"("parentId");
ALTER TABLE "TripMerge" ADD CONSTRAINT "TripMerge_sourceTripId_fkey" FOREIGN KEY ("sourceTripId") REFERENCES "Trip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TripMerge" ADD CONSTRAINT "TripMerge_targetTripId_fkey" FOREIGN KEY ("targetTripId") REFERENCES "Trip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TripMerge" ADD CONSTRAINT "TripMerge_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "TripMerge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Trip" ADD COLUMN "mergedIntoId" TEXT;
ALTER TABLE "Trip" ADD CONSTRAINT "Trip_mergedIntoId_fkey" FOREIGN KEY ("mergedIntoId") REFERENCES "Trip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Booking" ADD COLUMN "mergeId" TEXT;
CREATE INDEX "Booking_mergeId_idx" ON "Booking"("mergeId");
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_mergeId_fkey" FOREIGN KEY ("mergeId") REFERENCES "TripMerge"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- «دمج الرحلات» is the branch manager's by default (client design), in the panel and the cashier program; editable afterwards.
UPDATE "Rank"
SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['trips.merge', 'cashier:trips.merge']))
WHERE "id" = 'rank-branch-manager';
UPDATE "Rank"
SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['trips.merge']))
WHERE "id" = 'panel-rank-branch-manager';
