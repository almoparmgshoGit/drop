-- CreateEnum
CREATE TYPE "BusCharterStatus" AS ENUM ('CONFIRMED', 'CANCELLED');

-- AlterTable
ALTER TABLE "FinanceVoucher" ADD COLUMN     "busCharterId" TEXT;

-- CreateTable
CREATE TABLE "BusCharter" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "branchId" TEXT,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "days" INTEGER NOT NULL,
    "origin" TEXT,
    "destination" TEXT,
    "notes" TEXT,
    "status" "BusCharterStatus" NOT NULL DEFAULT 'CONFIRMED',
    "subtotal" DECIMAL(12,2) NOT NULL,
    "vatRate" DECIMAL(5,2) NOT NULL,
    "vat" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "cost" DECIMAL(12,2) NOT NULL,
    "invoiceId" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelledByName" TEXT,
    "cancelReason" TEXT,
    "refundAmount" DECIMAL(12,2),
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusCharter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusCharterBus" (
    "id" TEXT NOT NULL,
    "charterId" TEXT NOT NULL,
    "busId" TEXT NOT NULL,
    "plateNumber" TEXT NOT NULL,
    "vehicleTypeId" TEXT,
    "officeId" TEXT,
    "driverId" TEXT,
    "outboundCost" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "returnCost" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "salePrice" DECIMAL(10,2) NOT NULL,
    "notes" TEXT,

    CONSTRAINT "BusCharterBus_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BusCharter_code_key" ON "BusCharter"("code");

-- CreateIndex
CREATE UNIQUE INDEX "BusCharter_invoiceId_key" ON "BusCharter"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "BusCharter_idempotencyKey_key" ON "BusCharter"("idempotencyKey");

-- CreateIndex
CREATE INDEX "BusCharter_startDate_endDate_idx" ON "BusCharter"("startDate", "endDate");

-- CreateIndex
CREATE INDEX "BusCharter_companyId_idx" ON "BusCharter"("companyId");

-- CreateIndex
CREATE INDEX "BusCharter_branchId_startDate_idx" ON "BusCharter"("branchId", "startDate");

-- CreateIndex
CREATE INDEX "BusCharter_status_idx" ON "BusCharter"("status");

-- CreateIndex
CREATE INDEX "BusCharterBus_busId_idx" ON "BusCharterBus"("busId");

-- CreateIndex
CREATE INDEX "BusCharterBus_officeId_idx" ON "BusCharterBus"("officeId");

-- CreateIndex
CREATE INDEX "BusCharterBus_driverId_idx" ON "BusCharterBus"("driverId");

-- CreateIndex
CREATE UNIQUE INDEX "BusCharterBus_charterId_busId_key" ON "BusCharterBus"("charterId", "busId");

-- CreateIndex
CREATE INDEX "FinanceVoucher_busCharterId_idx" ON "FinanceVoucher"("busCharterId");

-- AddForeignKey
ALTER TABLE "FinanceVoucher" ADD CONSTRAINT "FinanceVoucher_busCharterId_fkey" FOREIGN KEY ("busCharterId") REFERENCES "BusCharter"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharter" ADD CONSTRAINT "BusCharter_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "ClientCompany"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharter" ADD CONSTRAINT "BusCharter_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharter" ADD CONSTRAINT "BusCharter_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "CompanyInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharterBus" ADD CONSTRAINT "BusCharterBus_charterId_fkey" FOREIGN KEY ("charterId") REFERENCES "BusCharter"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharterBus" ADD CONSTRAINT "BusCharterBus_busId_fkey" FOREIGN KEY ("busId") REFERENCES "Bus"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BusCharterBus" ADD CONSTRAINT "BusCharterBus_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- «حجز باصات» permissions, held by default by the branch manager rank in the panel and the cashier program (client,
-- 2026-12-19); editable afterwards from «الوظائف والرتب» like any other permission.
UPDATE "Rank"
SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY[
  'charters.view', 'charters.create', 'charters.costs', 'charters.cancel',
  'cashier:charters.view', 'cashier:charters.create', 'cashier:charters.costs', 'cashier:charters.cancel'
]))
WHERE "id" = 'rank-branch-manager';

-- Every invoice a charter issued (voided ones too), for the tax return.
ALTER TABLE "CompanyInvoice" ADD COLUMN "charterId" TEXT;
CREATE INDEX "CompanyInvoice_charterId_idx" ON "CompanyInvoice"("charterId");
ALTER TABLE "CompanyInvoice" ADD CONSTRAINT "CompanyInvoice_charterId_fkey" FOREIGN KEY ("charterId") REFERENCES "BusCharter"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
