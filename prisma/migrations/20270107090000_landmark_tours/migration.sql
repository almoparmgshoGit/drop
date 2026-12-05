-- Landmarks tours (زيارة معالم فقط): a trip that tours one city's landmarks and comes back to where it started.
ALTER TYPE "BookingServiceType" ADD VALUE IF NOT EXISTS 'VISITS_ONLY';
ALTER TABLE "TripVisit" ADD COLUMN "stopMinutes" INTEGER;
ALTER TABLE "TripVisit" ADD COLUMN "travelMinutes" INTEGER;
ALTER TABLE "TripVisit" ADD COLUMN "activity" TEXT;
