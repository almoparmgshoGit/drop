-- A trip-account office expense (مصاريف الرحلة) paid in cash leaves the recorder's cash box, and goes back in when voided.
ALTER TABLE "TripAccountEntry" ADD COLUMN "method" "CollectionMethod";
ALTER TABLE "CashMovement" ADD COLUMN "tripAccountEntryId" TEXT;
CREATE INDEX "CashMovement_tripAccountEntryId_idx" ON "CashMovement"("tripAccountEntryId");
