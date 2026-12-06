-- Marketers are outside sellers, never tied to a branch (a branch's own sellers are its cashiers).
ALTER TABLE "Marketer" DROP CONSTRAINT IF EXISTS "Marketer_branchId_fkey";
DROP INDEX IF EXISTS "Marketer_branchId_idx";
ALTER TABLE "Marketer" DROP COLUMN IF EXISTS "branchId";

-- What each marketer may book themselves from the cashier program.
ALTER TABLE "Marketer" ADD COLUMN "bookTrips" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Marketer" ADD COLUMN "bookPackages" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Marketer" ADD COLUMN "bookVisits" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Marketer" ADD COLUMN "bookStays" BOOLEAN NOT NULL DEFAULT false;

-- Marketer sign-ins carry no branch either.
UPDATE "User" SET "branchId" = NULL
WHERE "id" IN (SELECT "userId" FROM "Marketer" WHERE "userId" IS NOT NULL UNION SELECT "userId" FROM "MarketerEmployee" WHERE "userId" IS NOT NULL);

-- A hotel-only stay booked by a marketer.
ALTER TABLE "StayBooking" ADD COLUMN "marketerId" TEXT;
ALTER TABLE "StayBooking" ADD COLUMN "marketerCode" TEXT;
ALTER TABLE "StayBooking" ADD COLUMN "marketerEmployeeId" TEXT;
CREATE INDEX "StayBooking_marketerId_idx" ON "StayBooking"("marketerId");
ALTER TABLE "StayBooking" ADD CONSTRAINT "StayBooking_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "StayBooking" ADD CONSTRAINT "StayBooking_marketerEmployeeId_fkey" FOREIGN KEY ("marketerEmployeeId") REFERENCES "MarketerEmployee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
