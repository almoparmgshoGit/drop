-- Letter designs (تصاميم الخطابات): one active design per kind of request prints its letters.
-- CreateTable
CREATE TABLE "LetterTemplate" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "SupplierRequestKind" NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "ratio" DOUBLE PRECISION NOT NULL DEFAULT 0.7071,
    "background" TEXT NOT NULL DEFAULT '#FFFFFF',
    "backgroundImage" TEXT,
    "elements" JSONB NOT NULL DEFAULT '[]',
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LetterTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LetterTemplate_kind_isActive_idx" ON "LetterTemplate"("kind", "isActive");
