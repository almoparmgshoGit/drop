-- A trip's bus may pick up from more than one departure area (city); null is the trip's own origin.
ALTER TABLE "BoardingPoint" ADD COLUMN "area" TEXT;

-- Extra cities the same bus leaves from, each with its own day, time and station.
CREATE TABLE "TripDepartureArea" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "station" TEXT,
    "departureTime" TIMESTAMP(3) NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "TripDepartureArea_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TripDepartureArea_tripId_idx" ON "TripDepartureArea"("tripId");
CREATE INDEX "TripDepartureArea_city_departureTime_idx" ON "TripDepartureArea"("city", "departureTime");
ALTER TABLE "TripDepartureArea" ADD CONSTRAINT "TripDepartureArea_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
