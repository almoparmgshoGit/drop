-- Multi-city route: wait and stop-sale per boarding city, intermediate destinations, per-pair prices, saved routes,
-- and the boarding / drop-off city of each booking.
ALTER TABLE "TripDepartureArea" ADD COLUMN "waitMinutes" INTEGER;
ALTER TABLE "TripDepartureArea" ADD COLUMN "stopSaleMinutes" INTEGER;

ALTER TABLE "Trip" ADD COLUMN "originWaitMinutes" INTEGER;
ALTER TABLE "Trip" ADD COLUMN "originStopSaleMinutes" INTEGER;
ALTER TABLE "Trip" ADD COLUMN "arrivalPlace" TEXT;

ALTER TABLE "Booking" ADD COLUMN "boardingCity" TEXT;
ALTER TABLE "Booking" ADD COLUMN "dropOffCity" TEXT;

CREATE TABLE "TripDestinationStop" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "place" TEXT,
    "arrivalTime" TIMESTAMP(3) NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "TripDestinationStop_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TripDestinationStop_tripId_idx" ON "TripDestinationStop"("tripId");
CREATE INDEX "TripDestinationStop_city_idx" ON "TripDestinationStop"("city");
ALTER TABLE "TripDestinationStop" ADD CONSTRAINT "TripDestinationStop_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "TripRoutePrice" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "fromCity" TEXT NOT NULL,
    "toCity" TEXT NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    CONSTRAINT "TripRoutePrice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TripRoutePrice_tripId_fromCity_toCity_key" ON "TripRoutePrice"("tripId", "fromCity", "toCity");
ALTER TABLE "TripRoutePrice" ADD CONSTRAINT "TripRoutePrice_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "RouteTemplate" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RouteTemplate_pkey" PRIMARY KEY ("id")
);
