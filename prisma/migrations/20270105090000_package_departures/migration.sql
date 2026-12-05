-- A trip may now be on more than one fixed package: each package's departure (outbound + its trip back) is its own row.
CREATE TABLE "PackageDeparture" (
    "id" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "returnTripId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PackageDeparture_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PackageDeparture_packageId_tripId_key" ON "PackageDeparture"("packageId", "tripId");
CREATE INDEX "PackageDeparture_tripId_idx" ON "PackageDeparture"("tripId");
CREATE INDEX "PackageDeparture_returnTripId_idx" ON "PackageDeparture"("returnTripId");

ALTER TABLE "PackageDeparture" ADD CONSTRAINT "PackageDeparture_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "Package"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PackageDeparture" ADD CONSTRAINT "PackageDeparture_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PackageDeparture" ADD CONSTRAINT "PackageDeparture_returnTripId_fkey" FOREIGN KEY ("returnTripId") REFERENCES "Trip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Every trip already on a package keeps it, with the trip back set for it.
INSERT INTO "PackageDeparture" ("id", "packageId", "tripId", "returnTripId")
SELECT gen_random_uuid()::text, t."packageId", t."id", t."packageReturnTripId"
FROM "Trip" t
WHERE t."packageId" IS NOT NULL;

ALTER TABLE "Trip" DROP CONSTRAINT IF EXISTS "Trip_packageReturnTripId_fkey";
ALTER TABLE "Trip" DROP CONSTRAINT IF EXISTS "Trip_packageId_fkey";
DROP INDEX IF EXISTS "Trip_packageReturnTripId_idx";
ALTER TABLE "Trip" DROP COLUMN "packageReturnTripId";
ALTER TABLE "Trip" DROP COLUMN "packageId";
