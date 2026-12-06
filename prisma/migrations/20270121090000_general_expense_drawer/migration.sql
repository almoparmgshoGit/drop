-- A general expense paid in cash leaves the recorder's cash box, and goes back in when voided.
ALTER TABLE "CashMovement" ADD COLUMN "generalExpenseId" TEXT;
CREATE INDEX "CashMovement_generalExpenseId_idx" ON "CashMovement"("generalExpenseId");
