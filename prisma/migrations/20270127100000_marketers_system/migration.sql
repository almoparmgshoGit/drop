-- Marketers system: companies with employees, a commission contract per marketer, commission kept per booking, payouts.
CREATE TYPE "MarketerKind" AS ENUM ('COMPANY', 'INDIVIDUAL');
CREATE TYPE "MarketerCommissionType" AS ENUM ('PER_SEAT', 'PERCENT');
CREATE TYPE "MarketerCommissionStatus" AS ENUM ('EARNED', 'PAID', 'VOID');

-- Existing marketers become individuals on the global per-seat tiers, the rule they were paid by until now.
ALTER TABLE "Marketer" ADD COLUMN "kind" "MarketerKind" NOT NULL DEFAULT 'INDIVIDUAL';
ALTER TABLE "Marketer" ADD COLUMN "commissionType" "MarketerCommissionType" NOT NULL DEFAULT 'PER_SEAT';
ALTER TABLE "Marketer" ADD COLUMN "commissionValue" DECIMAL(10,2);
ALTER TABLE "Marketer" ADD COLUMN "commissionTiers" JSONB;

CREATE TABLE "MarketerEmployee" (
    "id" TEXT NOT NULL,
    "marketerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "userId" TEXT,
    "status" "MarketerStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketerEmployee_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketerEmployee_userId_key" ON "MarketerEmployee"("userId");
CREATE INDEX "MarketerEmployee_marketerId_idx" ON "MarketerEmployee"("marketerId");
ALTER TABLE "MarketerEmployee" ADD CONSTRAINT "MarketerEmployee_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketerEmployee" ADD CONSTRAINT "MarketerEmployee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Booking" ADD COLUMN "marketerEmployeeId" TEXT;
CREATE INDEX "Booking_marketerEmployeeId_idx" ON "Booking"("marketerEmployeeId");
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_marketerEmployeeId_fkey" FOREIGN KEY ("marketerEmployeeId") REFERENCES "MarketerEmployee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "MarketerHoldRequest" ADD COLUMN "marketerEmployeeId" TEXT;
ALTER TABLE "MarketerHoldRequest" ADD CONSTRAINT "MarketerHoldRequest_marketerEmployeeId_fkey" FOREIGN KEY ("marketerEmployeeId") REFERENCES "MarketerEmployee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "MarketerPayout" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "marketerId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" "CollectionMethod" NOT NULL DEFAULT 'TRANSFER',
    "reference" TEXT,
    "paidOn" DATE NOT NULL,
    "notes" TEXT,
    "generalExpenseId" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedByName" TEXT,
    "voidReason" TEXT,
    CONSTRAINT "MarketerPayout_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketerPayout_number_key" ON "MarketerPayout"("number");
CREATE UNIQUE INDEX "MarketerPayout_generalExpenseId_key" ON "MarketerPayout"("generalExpenseId");
CREATE UNIQUE INDEX "MarketerPayout_idempotencyKey_key" ON "MarketerPayout"("idempotencyKey");
CREATE INDEX "MarketerPayout_marketerId_paidOn_idx" ON "MarketerPayout"("marketerId", "paidOn");
ALTER TABLE "MarketerPayout" ADD CONSTRAINT "MarketerPayout_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarketerPayout" ADD CONSTRAINT "MarketerPayout_generalExpenseId_fkey" FOREIGN KEY ("generalExpenseId") REFERENCES "GeneralExpense"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "MarketerCommission" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "marketerId" TEXT NOT NULL,
    "marketerEmployeeId" TEXT,
    "month" TEXT NOT NULL,
    "seats" INTEGER NOT NULL,
    "boardedSeats" INTEGER NOT NULL,
    "bookingTotal" DECIMAL(10,2) NOT NULL,
    "baseAmount" DECIMAL(10,2) NOT NULL,
    "type" "MarketerCommissionType" NOT NULL,
    "rate" DECIMAL(10,2) NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "status" "MarketerCommissionStatus" NOT NULL DEFAULT 'EARNED',
    "voidReason" TEXT,
    "frozenAt" TIMESTAMP(3),
    "payoutId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketerCommission_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketerCommission_bookingId_key" ON "MarketerCommission"("bookingId");
CREATE INDEX "MarketerCommission_marketerId_month_idx" ON "MarketerCommission"("marketerId", "month");
CREATE INDEX "MarketerCommission_marketerEmployeeId_idx" ON "MarketerCommission"("marketerEmployeeId");
CREATE INDEX "MarketerCommission_status_idx" ON "MarketerCommission"("status");
CREATE INDEX "MarketerCommission_payoutId_idx" ON "MarketerCommission"("payoutId");
ALTER TABLE "MarketerCommission" ADD CONSTRAINT "MarketerCommission_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketerCommission" ADD CONSTRAINT "MarketerCommission_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketerCommission" ADD CONSTRAINT "MarketerCommission_marketerEmployeeId_fkey" FOREIGN KEY ("marketerEmployeeId") REFERENCES "MarketerEmployee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MarketerCommission" ADD CONSTRAINT "MarketerCommission_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "MarketerPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;
