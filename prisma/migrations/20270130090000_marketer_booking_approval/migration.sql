-- A marketer's own booking waits for a cashier's approval; the approving cashier is recorded on it.
CREATE TYPE "MarketerApproval" AS ENUM ('PENDING', 'APPROVED', 'DECLINED');

ALTER TABLE "Booking"
  ADD COLUMN "marketerApproval" "MarketerApproval",
  ADD COLUMN "marketerApprovedById" TEXT,
  ADD COLUMN "marketerApprovedByName" TEXT,
  ADD COLUMN "marketerApprovedAt" TIMESTAMP(3),
  ADD COLUMN "marketerDeclineReason" TEXT;

ALTER TABLE "StayBooking"
  ADD COLUMN "marketerApproval" "MarketerApproval",
  ADD COLUMN "marketerApprovedById" TEXT,
  ADD COLUMN "marketerApprovedByName" TEXT,
  ADD COLUMN "marketerApprovedAt" TIMESTAMP(3),
  ADD COLUMN "marketerDeclineReason" TEXT;

-- Marketer bookings made before approval existed were taken straight away: they count as approved.
UPDATE "Booking" SET "marketerApproval" = 'APPROVED'
  WHERE "marketerId" IS NOT NULL AND "branchId" IS NULL AND "source" = 'BRANCH';
UPDATE "StayBooking" SET "marketerApproval" = 'APPROVED'
  WHERE "marketerId" IS NOT NULL AND "branchId" IS NULL AND "source" = 'BRANCH';

CREATE INDEX "Booking_marketerApproval_idx" ON "Booking"("marketerApproval");
CREATE INDEX "StayBooking_marketerApproval_idx" ON "StayBooking"("marketerApproval");
