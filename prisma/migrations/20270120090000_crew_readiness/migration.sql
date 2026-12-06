-- Team app: crew readiness on each trip supervisor, and the driver's photo check before the trip.
ALTER TABLE "TripSupervisor" ADD COLUMN "manifestReceivedAt" TIMESTAMP(3);
ALTER TABLE "TripSupervisor" ADD COLUMN "custodyReceivedAt" TIMESTAMP(3);
ALTER TABLE "TripSupervisor" ADD COLUMN "readyConfirmedAt" TIMESTAMP(3);

CREATE TABLE "TripInspectionPhoto" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TripInspectionPhoto_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TripInspectionPhoto_tripId_driverId_item_key" ON "TripInspectionPhoto"("tripId", "driverId", "item");
CREATE INDEX "TripInspectionPhoto_tripId_idx" ON "TripInspectionPhoto"("tripId");

ALTER TABLE "TripInspectionPhoto" ADD CONSTRAINT "TripInspectionPhoto_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
