-- Vouchers (السندات): receipt and payment vouchers, client companies and their invoices, general suppliers.
-- CreateEnum
CREATE TYPE "FinanceVoucherKind" AS ENUM ('RECEIPT', 'PAYMENT');

-- CreateEnum
CREATE TYPE "FinanceVoucherStatus" AS ENUM ('DRAFT', 'PENDING', 'APPROVED', 'POSTED', 'REJECTED', 'VOIDED');

-- CreateEnum
CREATE TYPE "VoucherParty" AS ENUM ('CUSTOMER', 'COMPANY', 'EMPLOYEE', 'SUPPLIER', 'HOTEL', 'BUS_OFFICE', 'FREE');

-- CreateEnum
CREATE TYPE "VoucherPostTarget" AS ENUM ('OFFICE', 'BUS', 'HOTEL', 'OTHER');

-- CreateEnum
CREATE TYPE "ReceiptPurpose" AS ENUM ('INVOICE_PAYMENT', 'ADVANCE', 'OTHER_INCOME');

-- AlterEnum


ALTER TYPE "CashMovementType" ADD VALUE 'VOUCHER_IN';
ALTER TYPE "CashMovementType" ADD VALUE 'VOUCHER_OUT';

-- AlterTable
ALTER TABLE "CashMovement" ADD COLUMN     "voucherId" TEXT;

-- CreateTable
CREATE TABLE "ClientCompany" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "vatNumber" TEXT,
    "crNumber" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "city" TEXT,
    "address" TEXT,
    "contactName" TEXT,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientCompany_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyInvoice" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "branchId" TEXT,
    "issueDate" DATE NOT NULL,
    "dueDate" DATE,
    "description" TEXT NOT NULL,
    "lines" JSONB NOT NULL,
    "subtotal" DECIMAL(12,2) NOT NULL,
    "vatRate" DECIMAL(5,2) NOT NULL,
    "vat" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "notes" TEXT,
    "buyer" JSONB NOT NULL,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedAt" TIMESTAMP(3),
    "voidedByName" TEXT,
    "voidReason" TEXT,

    CONSTRAINT "CompanyInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Supplier" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "vatNumber" TEXT,
    "phone" TEXT,
    "city" TEXT,
    "iban" TEXT,
    "openingBalance" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceVoucher" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "FinanceVoucherKind" NOT NULL,
    "status" "FinanceVoucherStatus" NOT NULL,
    "date" DATE NOT NULL,
    "branchId" TEXT,
    "branchName" TEXT,
    "partyType" "VoucherParty" NOT NULL,
    "partyName" TEXT NOT NULL,
    "partyDetail" TEXT,
    "customerId" TEXT,
    "employeeId" TEXT,
    "hotelId" TEXT,
    "busOfficeId" TEXT,
    "companyId" TEXT,
    "supplierId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" "CollectionMethod" NOT NULL,
    "reference" TEXT,
    "description" TEXT NOT NULL,
    "purpose" "ReceiptPurpose",
    "companyInvoiceId" TEXT,
    "postTarget" "VoucherPostTarget",
    "expenseCategory" "GeneralExpenseCategory",
    "tripId" TEXT,
    "tripCode" TEXT,
    "statementMonth" TEXT,
    "balanceBefore" DECIMAL(12,2),
    "invoiceTotal" DECIMAL(12,2),
    "needsApproval" BOOLEAN NOT NULL DEFAULT false,
    "approvedById" TEXT,
    "approvedByName" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectedByName" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "cashSessionId" TEXT,
    "postedById" TEXT,
    "postedByName" TEXT,
    "postedAt" TIMESTAMP(3),
    "generalExpenseId" TEXT,
    "hotelPaymentId" TEXT,
    "busOfficePaymentId" TEXT,
    "idempotencyKey" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "voidedAt" TIMESTAMP(3),
    "voidedByName" TEXT,
    "voidReason" TEXT,

    CONSTRAINT "FinanceVoucher_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceVoucherAttachment" (
    "id" TEXT NOT NULL,
    "voucherId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceVoucherAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DocumentCounter" (
    "key" TEXT NOT NULL,
    "value" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DocumentCounter_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClientCompany_number_key" ON "ClientCompany"("number");

-- CreateIndex
CREATE INDEX "ClientCompany_name_idx" ON "ClientCompany"("name");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyInvoice_code_key" ON "CompanyInvoice"("code");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyInvoice_idempotencyKey_key" ON "CompanyInvoice"("idempotencyKey");

-- CreateIndex
CREATE INDEX "CompanyInvoice_companyId_issueDate_idx" ON "CompanyInvoice"("companyId", "issueDate");

-- CreateIndex
CREATE INDEX "CompanyInvoice_issueDate_idx" ON "CompanyInvoice"("issueDate");

-- CreateIndex
CREATE UNIQUE INDEX "Supplier_number_key" ON "Supplier"("number");

-- CreateIndex
CREATE INDEX "Supplier_name_idx" ON "Supplier"("name");

-- CreateIndex
CREATE UNIQUE INDEX "FinanceVoucher_code_key" ON "FinanceVoucher"("code");

-- CreateIndex
CREATE UNIQUE INDEX "FinanceVoucher_idempotencyKey_key" ON "FinanceVoucher"("idempotencyKey");

-- CreateIndex
CREATE INDEX "FinanceVoucher_kind_date_idx" ON "FinanceVoucher"("kind", "date");

-- CreateIndex
CREATE INDEX "FinanceVoucher_status_idx" ON "FinanceVoucher"("status");

-- CreateIndex
CREATE INDEX "FinanceVoucher_branchId_date_idx" ON "FinanceVoucher"("branchId", "date");

-- CreateIndex
CREATE INDEX "FinanceVoucher_companyId_idx" ON "FinanceVoucher"("companyId");

-- CreateIndex
CREATE INDEX "FinanceVoucher_supplierId_idx" ON "FinanceVoucher"("supplierId");

-- CreateIndex
CREATE INDEX "FinanceVoucher_companyInvoiceId_idx" ON "FinanceVoucher"("companyInvoiceId");

-- CreateIndex
CREATE INDEX "FinanceVoucherAttachment_voucherId_idx" ON "FinanceVoucherAttachment"("voucherId");

-- AddForeignKey
ALTER TABLE "CompanyInvoice" ADD CONSTRAINT "CompanyInvoice_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "ClientCompany"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyInvoice" ADD CONSTRAINT "CompanyInvoice_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceVoucher" ADD CONSTRAINT "FinanceVoucher_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceVoucher" ADD CONSTRAINT "FinanceVoucher_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "ClientCompany"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceVoucher" ADD CONSTRAINT "FinanceVoucher_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceVoucher" ADD CONSTRAINT "FinanceVoucher_companyInvoiceId_fkey" FOREIGN KEY ("companyInvoiceId") REFERENCES "CompanyInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceVoucherAttachment" ADD CONSTRAINT "FinanceVoucherAttachment_voucherId_fkey" FOREIGN KEY ("voucherId") REFERENCES "FinanceVoucher"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "FinanceVoucher" ADD CONSTRAINT "FinanceVoucher_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "CompanyInvoice" ADD CONSTRAINT "CompanyInvoice_total_positive" CHECK ("total" > 0);
CREATE INDEX "CashMovement_voucherId_idx" ON "CashMovement"("voucherId");
