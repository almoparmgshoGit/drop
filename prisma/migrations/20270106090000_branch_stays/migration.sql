-- Hotel-only stays (سكن فقط) can now be booked by a branch employee from the panel, paid in part or in full at the counter.
ALTER TABLE "StayBooking" ADD COLUMN "guestList" JSONB;
ALTER TABLE "StayBooking" ADD COLUMN "source" "BookingSource" NOT NULL DEFAULT 'APP';
ALTER TABLE "StayBooking" ADD COLUMN "branchId" TEXT;
ALTER TABLE "StayBooking" ADD COLUMN "createdById" TEXT;
ALTER TABLE "StayBooking" ADD COLUMN "createdByName" TEXT;
CREATE INDEX "StayBooking_branchId_idx" ON "StayBooking"("branchId");
ALTER TABLE "StayBooking" ADD CONSTRAINT "StayBooking_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "StayCollection" (
    "id" TEXT NOT NULL,
    "stayBookingId" TEXT NOT NULL,
    "method" "CollectionMethod" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "branchId" TEXT NOT NULL,
    "reference" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StayCollection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StayCollection_idempotencyKey_key" ON "StayCollection"("idempotencyKey");
CREATE INDEX "StayCollection_stayBookingId_idx" ON "StayCollection"("stayBookingId");
CREATE INDEX "StayCollection_branchId_createdAt_idx" ON "StayCollection"("branchId", "createdAt");
ALTER TABLE "StayCollection" ADD CONSTRAINT "StayCollection_stayBookingId_fkey" FOREIGN KEY ("stayBookingId") REFERENCES "StayBooking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StayCollection" ADD CONSTRAINT "StayCollection_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Cash a drawer took for a stay points at it, as cash for a trip booking points at the booking.
ALTER TABLE "CashMovement" ADD COLUMN "stayBookingId" TEXT;
CREATE INDEX "CashMovement_stayBookingId_idx" ON "CashMovement"("stayBookingId");
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_stayBookingId_fkey" FOREIGN KEY ("stayBookingId") REFERENCES "StayBooking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
