-- A trip's bus may pick up from more than one departure area (city); null is the trip's own origin.
ALTER TABLE "BoardingPoint" ADD COLUMN "area" TEXT;
