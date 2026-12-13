-- Owner decision (2026-12-13): per branch, whether its staff also see the app / website bookings (no branch, not a
-- marketer's) on its city's trips. Off for every branch until the owner turns it on.
ALTER TABLE "Branch" ADD COLUMN IF NOT EXISTS "seesOnlineBookings" BOOLEAN NOT NULL DEFAULT false;
