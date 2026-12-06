-- Marketers (المسوّقون): outside people who bring customers to the counter, their customers, codes on bookings and seat-hold requests.
CREATE TYPE "MarketerStatus" AS ENUM ('ACTIVE', 'SUSPENDED');
CREATE TYPE "MarketerHoldStatus" AS ENUM ('PENDING', 'HELD', 'DECLINED', 'BOOKED', 'CANCELLED');

CREATE TABLE "Marketer" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "branchId" TEXT,
    "status" "MarketerStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "userId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Marketer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Marketer_code_key" ON "Marketer"("code");
CREATE UNIQUE INDEX "Marketer_userId_key" ON "Marketer"("userId");
CREATE INDEX "Marketer_branchId_idx" ON "Marketer"("branchId");
CREATE INDEX "Marketer_phone_idx" ON "Marketer"("phone");
ALTER TABLE "Marketer" ADD CONSTRAINT "Marketer_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Marketer" ADD CONSTRAINT "Marketer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "MarketerHoldRequest" (
    "id" TEXT NOT NULL,
    "marketerId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "seatCount" INTEGER NOT NULL,
    "category" "BookingCategory" NOT NULL DEFAULT 'FAMILY',
    "customerName" TEXT,
    "customerPhone" TEXT,
    "note" TEXT,
    "status" "MarketerHoldStatus" NOT NULL DEFAULT 'PENDING',
    "seats" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "heldUntil" TIMESTAMP(3),
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "declineReason" TEXT,
    "bookingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketerHoldRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MarketerHoldRequest_status_createdAt_idx" ON "MarketerHoldRequest"("status", "createdAt");
CREATE INDEX "MarketerHoldRequest_marketerId_createdAt_idx" ON "MarketerHoldRequest"("marketerId", "createdAt");
CREATE INDEX "MarketerHoldRequest_tripId_idx" ON "MarketerHoldRequest"("tripId");
ALTER TABLE "MarketerHoldRequest" ADD CONSTRAINT "MarketerHoldRequest_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketerHoldRequest" ADD CONSTRAINT "MarketerHoldRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketerHoldRequest" ADD CONSTRAINT "MarketerHoldRequest_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The code typed at the counter, kept on the booking as printed.
ALTER TABLE "Booking" ADD COLUMN "marketerId" TEXT;
ALTER TABLE "Booking" ADD COLUMN "marketerCode" TEXT;
CREATE INDEX "Booking_marketerId_idx" ON "Booking"("marketerId");
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The marketer a customer belongs to, from their first booking with a code.
ALTER TABLE "User" ADD COLUMN "attributedMarketerId" TEXT;
CREATE INDEX "User_attributedMarketerId_idx" ON "User"("attributedMarketerId");
ALTER TABLE "User" ADD CONSTRAINT "User_attributedMarketerId_fkey" FOREIGN KEY ("attributedMarketerId") REFERENCES "Marketer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Counter staff answer the marketers' hold requests: ranks that book at the counter gain marketers.view.
UPDATE "Rank"
SET "permissions" = array_append("permissions", 'marketers.view')
WHERE 'bookings.create' = ANY("permissions") AND NOT ('marketers.view' = ANY("permissions"));

-- Commission tiers (seats this month -> SAR per boarded transport seat), editable from the cashier's marketers page.
INSERT INTO "Setting" ("key", "value", "updatedAt")
VALUES ('marketerCommissionTiers', '[{"fromSeats":0,"amount":8},{"fromSeats":30,"amount":10},{"fromSeats":60,"amount":12},{"fromSeats":100,"amount":15}]', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
