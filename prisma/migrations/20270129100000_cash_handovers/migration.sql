-- A cashier's handover (during the day or at closing) waits for the treasurer to count and receive it.
CREATE TYPE "CashHandoverKind" AS ENUM ('PARTIAL', 'CLOSING');
CREATE TYPE "CashHandoverStatus" AS ENUM ('PENDING', 'RECEIVED', 'CANCELLED');

CREATE TABLE "CashHandover" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "branchId" TEXT NOT NULL,
    "cashierSessionId" TEXT NOT NULL,
    "kind" "CashHandoverKind" NOT NULL,
    "status" "CashHandoverStatus" NOT NULL DEFAULT 'PENDING',
    "declaredAmount" DECIMAL(12,2) NOT NULL,
    "expectedBalance" DECIMAL(12,2),
    "closeNote" TEXT,
    "note" TEXT,
    "cashierId" TEXT NOT NULL,
    "cashierName" TEXT,
    "receivedAmount" DECIMAL(12,2),
    "shortage" DECIMAL(12,2),
    "surplus" DECIMAL(12,2),
    "custodyId" TEXT,
    "receiveNote" TEXT,
    "receivedById" TEXT,
    "receivedByName" TEXT,
    "receivedAt" TIMESTAMP(3),
    "cancelledByName" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CashHandover_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CashHandover_number_key" ON "CashHandover"("number");
CREATE UNIQUE INDEX "CashHandover_custodyId_key" ON "CashHandover"("custodyId");
CREATE INDEX "CashHandover_branchId_status_idx" ON "CashHandover"("branchId", "status");
CREATE INDEX "CashHandover_cashierSessionId_status_idx" ON "CashHandover"("cashierSessionId", "status");
-- One handover waiting at a time per cashier box.
CREATE UNIQUE INDEX "CashHandover_one_pending_per_box" ON "CashHandover"("cashierSessionId") WHERE "status" = 'PENDING';

ALTER TABLE "CashHandover" ADD CONSTRAINT "CashHandover_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashHandover" ADD CONSTRAINT "CashHandover_cashierSessionId_fkey" FOREIGN KEY ("cashierSessionId") REFERENCES "CashSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CashMovement" ADD COLUMN "handoverId" TEXT;
CREATE INDEX "CashMovement_handoverId_idx" ON "CashMovement"("handoverId");
