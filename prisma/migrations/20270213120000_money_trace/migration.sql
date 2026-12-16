-- «تتبع الأموال» (client request 2026-12-16): trace cash cashier → treasurer → branch → city → owner, and act on an
-- employee's cash account: deduct or waive a shortage, a penalty, a handover claim, and stopping new cash receipts.

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cashBlockedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cashBlockedReason" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "cashBlockedByName" TEXT;

CREATE TYPE "CashAccountActionKind" AS ENUM ('SHORTAGE_DEDUCTION', 'SHORTAGE_WAIVER', 'PENALTY', 'HANDOVER_CLAIM', 'CASH_BLOCK', 'CASH_UNBLOCK');

CREATE TABLE "CashAccountAction" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "userName" TEXT,
    "kind" "CashAccountActionKind" NOT NULL,
    "amount" DECIMAL(12,2),
    "custodyId" TEXT,
    "bookingId" TEXT,
    "movementId" TEXT,
    "penaltyId" TEXT,
    "payrollAdjustmentId" TEXT,
    "waived" DECIMAL(12,2),
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashAccountAction_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CashAccountAction_number_key" ON "CashAccountAction"("number");
CREATE INDEX "CashAccountAction_userId_createdAt_idx" ON "CashAccountAction"("userId", "createdAt");
CREATE INDEX "CashAccountAction_custodyId_idx" ON "CashAccountAction"("custodyId");
CREATE INDEX "CashAccountAction_bookingId_idx" ON "CashAccountAction"("bookingId");

-- The log is append-only.
CREATE OR REPLACE FUNCTION "reject_cash_account_action_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'CashAccountAction is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "cash_account_action_append_only" BEFORE UPDATE OR DELETE ON "CashAccountAction"
  FOR EACH ROW EXECUTE FUNCTION "reject_cash_account_action_change"();
