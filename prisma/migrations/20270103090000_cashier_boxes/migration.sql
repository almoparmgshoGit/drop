-- A box per cashier under each branch's main box.
CREATE TYPE "CashSessionKind" AS ENUM ('MAIN', 'CASHIER');

ALTER TYPE "CashMovementType" ADD VALUE 'CASHIER_FLOAT';
ALTER TYPE "CashMovementType" ADD VALUE 'CASHIER_HANDOVER';

ALTER TABLE "CashSession"
  ADD COLUMN "kind" "CashSessionKind" NOT NULL DEFAULT 'MAIN',
  ADD COLUMN "holderId" TEXT,
  ADD COLUMN "holderName" TEXT,
  ADD COLUMN "mainSessionId" TEXT;

ALTER TABLE "CashMovement" ADD COLUMN "cashierSessionId" TEXT;

ALTER TABLE "CashSession" ADD CONSTRAINT "CashSession_mainSessionId_fkey" FOREIGN KEY ("mainSessionId") REFERENCES "CashSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A cashier's box always names its cashier and its main box; a main box names neither.
ALTER TABLE "CashSession" ADD CONSTRAINT "CashSession_kind_shape" CHECK (
  ("kind" = 'MAIN' AND "holderId" IS NULL AND "mainSessionId" IS NULL) OR
  ("kind" = 'CASHIER' AND "holderId" IS NOT NULL AND "mainSessionId" IS NOT NULL)
);

-- One open main box per branch, and one open box per cashier.
DROP INDEX "CashSession_one_open_per_branch";
CREATE UNIQUE INDEX "CashSession_one_open_main_per_branch" ON "CashSession"("branchId") WHERE "status" = 'OPEN' AND "kind" = 'MAIN';
CREATE UNIQUE INDEX "CashSession_one_open_per_cashier" ON "CashSession"("holderId") WHERE "status" = 'OPEN' AND "kind" = 'CASHIER';

CREATE INDEX "CashSession_holderId_status_idx" ON "CashSession"("holderId", "status");
CREATE INDEX "CashSession_mainSessionId_idx" ON "CashSession"("mainSessionId");
