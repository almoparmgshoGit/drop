-- «سجل الطريق»: the driver's odometer, fuel left and actual times per trip, and the rest/fuel stops on the way.
CREATE TYPE "TripFuelLevel" AS ENUM ('QUARTER', 'HALF', 'THREE_QUARTERS', 'FULL');
CREATE TYPE "TripRoadStopType" AS ENUM ('REST', 'FUEL');

CREATE TABLE "TripRoadLog" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "startOdometer" INTEGER,
    "endOdometer" INTEGER,
    "fuelLevel" "TripFuelLevel",
    "actualStartAt" TIMESTAMP(3),
    "actualEndAt" TIMESTAMP(3),
    "note" TEXT,
    "endPhotoName" TEXT,
    "endPhotoMime" TEXT,
    "endPhotoSize" INTEGER,
    "endPhotoData" BYTEA,
    "endPhotoAt" TIMESTAMP(3),
    "updatedById" TEXT,
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TripRoadLog_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TripRoadLog_tripId_key" ON "TripRoadLog"("tripId");
ALTER TABLE "TripRoadLog" ADD CONSTRAINT "TripRoadLog_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "TripRoadStop" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "type" "TripRoadStopType" NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "accuracy" DOUBLE PRECISION,
    "fuelLiters" DECIMAL(8,2),
    "amount" DECIMAL(10,2),
    "note" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TripRoadStop_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TripRoadStop_idempotencyKey_key" ON "TripRoadStop"("idempotencyKey");
CREATE INDEX "TripRoadStop_tripId_at_idx" ON "TripRoadStop"("tripId", "at");
ALTER TABLE "TripRoadStop" ADD CONSTRAINT "TripRoadStop_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
