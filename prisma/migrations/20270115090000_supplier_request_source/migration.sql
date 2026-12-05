-- A bus or hotel request made from an accepted quotation keeps the quotation it came from.
-- AlterTable
ALTER TABLE "SupplierRequest" ADD COLUMN "sourceId" TEXT,
ADD COLUMN "sourceCode" TEXT;

-- CreateIndex
CREATE INDEX "SupplierRequest_sourceId_idx" ON "SupplierRequest"("sourceId");
