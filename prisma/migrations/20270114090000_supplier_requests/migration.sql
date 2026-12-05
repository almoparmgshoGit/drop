-- Supplier requests (طلبات الموردين): bus charter requests, room booking requests and quotations.
-- CreateEnum
CREATE TYPE "SupplierRequestKind" AS ENUM ('BUS_CHARTER', 'ROOM_BOOKING', 'QUOTATION');

-- CreateEnum
CREATE TYPE "SupplierRequestStatus" AS ENUM ('DRAFT', 'SENT', 'CONFIRMED', 'REJECTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "SupplierRequest" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "SupplierRequestKind" NOT NULL,
    "status" "SupplierRequestStatus" NOT NULL DEFAULT 'DRAFT',
    "date" DATE NOT NULL,
    "replyBy" DATE,
    "serviceFrom" DATE,
    "serviceTo" DATE,
    "branchId" TEXT,
    "branchName" TEXT,
    "tripId" TEXT,
    "tripCode" TEXT,
    "partyId" TEXT,
    "party" JSONB NOT NULL,
    "contactName" TEXT,
    "lines" JSONB NOT NULL,
    "terms" TEXT[],
    "notes" TEXT,
    "subtotal" DECIMAL(12,2),
    "vatRate" DECIMAL(5,2),
    "vat" DECIMAL(12,2),
    "total" DECIMAL(12,2),
    "sentAt" TIMESTAMP(3),
    "confirmationNo" TEXT,
    "confirmedQty" INTEGER,
    "confirmedRate" DECIMAL(12,2),
    "confirmationDetails" JSONB,
    "confirmationNote" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "confirmedByName" TEXT,
    "rejectReason" TEXT,
    "cancelReason" TEXT,
    "closedAt" TIMESTAMP(3),
    "closedByName" TEXT,
    "companyInvoiceId" TEXT,
    "companyInvoiceCode" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierRequest_code_key" ON "SupplierRequest"("code");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierRequest_companyInvoiceId_key" ON "SupplierRequest"("companyInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierRequest_idempotencyKey_key" ON "SupplierRequest"("idempotencyKey");

-- CreateIndex
CREATE INDEX "SupplierRequest_kind_date_idx" ON "SupplierRequest"("kind", "date");

-- CreateIndex
CREATE INDEX "SupplierRequest_status_idx" ON "SupplierRequest"("status");

-- CreateIndex
CREATE INDEX "SupplierRequest_partyId_idx" ON "SupplierRequest"("partyId");

-- CreateIndex
CREATE INDEX "SupplierRequest_tripId_idx" ON "SupplierRequest"("tripId");
