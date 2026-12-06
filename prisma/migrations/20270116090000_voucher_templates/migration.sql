-- تصميم السندات: printable designs for receipt and payment vouchers, one officially adopted per paper and kind.
-- CreateTable
CREATE TABLE "VoucherTemplate" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "FinanceVoucherKind",
    "paper" TEXT NOT NULL DEFAULT 'A4',
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "ratio" DOUBLE PRECISION NOT NULL DEFAULT 0.7071,
    "background" TEXT NOT NULL DEFAULT '#FFFFFF',
    "backgroundImage" TEXT,
    "elements" JSONB NOT NULL DEFAULT '[]',
    "adoptedByName" TEXT,
    "adoptedAt" TIMESTAMP(3),
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VoucherTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VoucherTemplate_paper_kind_isActive_idx" ON "VoucherTemplate"("paper", "kind", "isActive");
