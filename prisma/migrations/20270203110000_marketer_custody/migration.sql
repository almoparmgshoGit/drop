-- Marketers' own powers (direct booking, printing, collecting) and the custody of the cash they collect.
CREATE TYPE "MarketerSettlementKind" AS ENUM ('BRANCH_CASH', 'BANK_TRANSFER', 'COMMISSION');
CREATE TYPE "MarketerSettlementStatus" AS ENUM ('PENDING', 'CONFIRMED', 'REJECTED', 'VOIDED');

ALTER TABLE "Marketer"
  ADD COLUMN "allowDirect" BOOLEAN,
  ADD COLUMN "allowPrint" BOOLEAN,
  ADD COLUMN "allowCollect" BOOLEAN,
  ADD COLUMN "custodyLimit" DECIMAL(12,2),
  ADD COLUMN "custodyMaxDays" INTEGER,
  ADD COLUMN "blockBookingOverCap" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "MarketerPayout" ADD COLUMN "custodyOffset" DECIMAL(12,2) NOT NULL DEFAULT 0;

ALTER TABLE "CashMovement" ADD COLUMN "marketerSettlementId" TEXT;

CREATE TABLE "MarketerCollection" (
    "id" TEXT NOT NULL,
    "marketerId" TEXT NOT NULL,
    "marketerEmployeeId" TEXT,
    "holderId" TEXT NOT NULL,
    "holderName" TEXT,
    "bookingId" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketerCollection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketerCollection_collectionId_key" ON "MarketerCollection"("collectionId");
CREATE INDEX "MarketerCollection_marketerId_createdAt_idx" ON "MarketerCollection"("marketerId", "createdAt");
CREATE INDEX "MarketerCollection_bookingId_idx" ON "MarketerCollection"("bookingId");
ALTER TABLE "MarketerCollection" ADD CONSTRAINT "MarketerCollection_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "MarketerSettlement" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "marketerId" TEXT NOT NULL,
    "kind" "MarketerSettlementKind" NOT NULL,
    "status" "MarketerSettlementStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(12,2) NOT NULL,
    "branchId" TEXT,
    "sessionId" TEXT,
    "payoutId" TEXT,
    "reference" TEXT,
    "note" TEXT,
    "receiptData" BYTEA,
    "receiptName" TEXT,
    "receiptType" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "idempotencyKey" TEXT,
    CONSTRAINT "MarketerSettlement_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketerSettlement_number_key" ON "MarketerSettlement"("number");
CREATE UNIQUE INDEX "MarketerSettlement_payoutId_key" ON "MarketerSettlement"("payoutId");
CREATE UNIQUE INDEX "MarketerSettlement_idempotencyKey_key" ON "MarketerSettlement"("idempotencyKey");
CREATE INDEX "MarketerSettlement_marketerId_status_idx" ON "MarketerSettlement"("marketerId", "status");
CREATE INDEX "MarketerSettlement_status_createdAt_idx" ON "MarketerSettlement"("status", "createdAt");
CREATE INDEX "MarketerSettlement_branchId_decidedAt_idx" ON "MarketerSettlement"("branchId", "decidedAt");
ALTER TABLE "MarketerSettlement" ADD CONSTRAINT "MarketerSettlement_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "MarketerSettlementAllocation" (
    "id" TEXT NOT NULL,
    "settlementId" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    CONSTRAINT "MarketerSettlementAllocation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MarketerSettlementAllocation_collectionId_idx" ON "MarketerSettlementAllocation"("collectionId");
CREATE INDEX "MarketerSettlementAllocation_settlementId_idx" ON "MarketerSettlementAllocation"("settlementId");
ALTER TABLE "MarketerSettlementAllocation" ADD CONSTRAINT "MarketerSettlementAllocation_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "MarketerSettlement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketerSettlementAllocation" ADD CONSTRAINT "MarketerSettlementAllocation_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "MarketerCollection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Marketers already printed their own bookings' invoices: their job keeps that as the new permission.
UPDATE "JobType" SET "permissions" = array_append("permissions", 'marketers.print')
WHERE "id" = 'job-marketer' AND NOT ('marketers.print' = ANY("permissions"));
