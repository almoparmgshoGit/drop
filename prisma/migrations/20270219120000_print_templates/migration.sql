-- تصميم الطباعة: one design per printed document and orientation.
CREATE TABLE "PrintTemplate" (
    "id" TEXT NOT NULL,
    "docKey" TEXT NOT NULL,
    "orientation" TEXT NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrintTemplate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PrintTemplate_docKey_orientation_key" ON "PrintTemplate"("docKey", "orientation");
