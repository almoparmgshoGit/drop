-- «غير محصّل بعد الرحلة» (client request 2026-12-13): a booking still unpaid after every trip of its journey ended is
-- closed by a manager's decision: deducted from an employee's salary (a SALARY_DEDUCTION collection + a payroll
-- deduction on the next open payroll), waived as a company loss (Payment.waivedAmount, taken off Payment.amount), or both.

ALTER TYPE "CollectionMethod" ADD VALUE IF NOT EXISTS 'SALARY_DEDUCTION';
ALTER TYPE "PayrollAdjustmentCategory" ADD VALUE IF NOT EXISTS 'UNCOLLECTED_BOOKING';

CREATE TYPE "UncollectedDecisionMode" AS ENUM ('DEDUCT', 'PARTIAL', 'WAIVE');
CREATE TYPE "UncollectedDecisionStatus" AS ENUM ('DECIDED', 'CANCELLED');

ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "waivedAmount" DECIMAL(10,2) NOT NULL DEFAULT 0;

CREATE TABLE "UncollectedDecision" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "bookingId" TEXT NOT NULL,
    "bookingIds" TEXT[],
    "branchId" TEXT,
    "tripId" TEXT,
    "mode" "UncollectedDecisionMode" NOT NULL,
    "amountDue" DECIMAL(12,2) NOT NULL,
    "deducted" DECIMAL(12,2) NOT NULL,
    "waived" DECIMAL(12,2) NOT NULL,
    "shares" JSONB NOT NULL,
    "employeeId" TEXT,
    "employeeName" TEXT,
    "employeeSource" TEXT,
    "payrollAdjustmentId" TEXT,
    "collectionIds" TEXT[],
    "decidedById" TEXT NOT NULL,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    "status" "UncollectedDecisionStatus" NOT NULL DEFAULT 'DECIDED',
    "cancelledById" TEXT,
    "cancelledByName" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,

    CONSTRAINT "UncollectedDecision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UncollectedDecision_amounts_check" CHECK ("deducted" >= 0 AND "waived" >= 0 AND "deducted" + "waived" = "amountDue" AND "amountDue" > 0)
);

CREATE UNIQUE INDEX "UncollectedDecision_number_key" ON "UncollectedDecision"("number");
CREATE UNIQUE INDEX "UncollectedDecision_payrollAdjustmentId_key" ON "UncollectedDecision"("payrollAdjustmentId");
CREATE INDEX "UncollectedDecision_bookingId_idx" ON "UncollectedDecision"("bookingId");
CREATE INDEX "UncollectedDecision_status_decidedAt_idx" ON "UncollectedDecision"("status", "decidedAt");
CREATE INDEX "UncollectedDecision_branchId_decidedAt_idx" ON "UncollectedDecision"("branchId", "decidedAt");
CREATE INDEX "UncollectedDecision_employeeId_idx" ON "UncollectedDecision"("employeeId");
-- One live decision per journey (on its earliest record); a cancelled one leaves room for a new decision.
CREATE UNIQUE INDEX "UncollectedDecision_one_live_per_booking" ON "UncollectedDecision"("bookingId") WHERE "status" = 'DECIDED';

ALTER TABLE "UncollectedDecision" ADD CONSTRAINT "UncollectedDecision_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UncollectedDecision" ADD CONSTRAINT "UncollectedDecision_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "UncollectedDecision" ADD CONSTRAINT "UncollectedDecision_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "UncollectedDecision" ADD CONSTRAINT "UncollectedDecision_payrollAdjustmentId_fkey" FOREIGN KEY ("payrollAdjustmentId") REFERENCES "PayrollAdjustment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- BookingCollection stays append-only, with one exception: cancelling an UncollectedDecision removes its own
-- SALARY_DEDUCTION rows (no money ever moved for them), and only inside a transaction that set durob.void_salary_deduction.
CREATE OR REPLACE FUNCTION "reject_booking_collection_change"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD."method"::text = 'SALARY_DEDUCTION' AND current_setting('durob.void_salary_deduction', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'BookingCollection is append-only';
END;
$$ LANGUAGE plpgsql;
