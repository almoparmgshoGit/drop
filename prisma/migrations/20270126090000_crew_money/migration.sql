-- Team app money: collection on the bus joins the supervisor's custody, and other trip income (تسجيل إيراد).

-- AlterEnum
ALTER TYPE "CashMovementType" ADD VALUE 'TRIP_INCOME';

-- CreateEnum
CREATE TYPE "TripIncomeType" AS ENUM ('EXTRA_LUGGAGE', 'OTHER');

-- AlterTable
ALTER TABLE "Custody" ADD COLUMN "collectedAmount" DECIMAL(12,2),
ADD COLUMN "incomeAmount" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "CrewCollection" ADD COLUMN "custodyId" TEXT;
CREATE INDEX "CrewCollection_custodyId_idx" ON "CrewCollection"("custodyId");

-- CreateTable
CREATE TABLE "TripIncome" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "type" "TripIncomeType" NOT NULL,
    "method" "CollectionMethod" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "custodyId" TEXT,
    "bookingId" TEXT,
    "passengerName" TEXT,
    "bookingReference" TEXT,
    "note" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedByName" TEXT,
    "voidReason" TEXT,

    CONSTRAINT "TripIncome_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TripIncome_amount_positive" CHECK ("amount" > 0),
    -- Only cash sits in a custody; card income never does.
    CONSTRAINT "TripIncome_custody_cash_only" CHECK ("custodyId" IS NULL OR "method" = 'CASH')
);

CREATE UNIQUE INDEX "TripIncome_idempotencyKey_key" ON "TripIncome"("idempotencyKey");
CREATE INDEX "TripIncome_tripId_createdAt_idx" ON "TripIncome"("tripId", "createdAt");
CREATE INDEX "TripIncome_custodyId_idx" ON "TripIncome"("custodyId");

-- AddForeignKey
ALTER TABLE "TripIncome" ADD CONSTRAINT "TripIncome_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
