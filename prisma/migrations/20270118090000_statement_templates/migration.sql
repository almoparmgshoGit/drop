-- Supplier statements on the A4 form (كشف حساب الفندق / مكتب الباصات): their designs and their printed numbers.
-- CreateEnum
CREATE TYPE "StatementDocKind" AS ENUM ('HOTEL', 'BUS');

-- CreateTable
CREATE TABLE "StatementTemplate" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "StatementDocKind" NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "ratio" DOUBLE PRECISION NOT NULL DEFAULT 0.7071,
    "background" TEXT NOT NULL DEFAULT '#FFFFFF',
    "backgroundImage" TEXT,
    "elements" JSONB NOT NULL DEFAULT '[]',
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StatementTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StatementIssue" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "StatementDocKind" NOT NULL,
    "partyId" TEXT NOT NULL,
    "partyName" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT '',
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedByName" TEXT,

    CONSTRAINT "StatementIssue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StatementTemplate_kind_isActive_idx" ON "StatementTemplate"("kind", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "StatementIssue_code_key" ON "StatementIssue"("code");

-- CreateIndex
CREATE UNIQUE INDEX "StatementIssue_kind_partyId_from_to_scope_key" ON "StatementIssue"("kind", "partyId", "from", "to", "scope");
