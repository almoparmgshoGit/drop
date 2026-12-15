-- CreateEnum
CREATE TYPE "MarketerWithdrawalStatus" AS ENUM ('PENDING', 'PAID', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "payLinkSentAt" TIMESTAMP(3),
ADD COLUMN     "payToken" TEXT;

-- AlterTable
ALTER TABLE "Marketer" ADD COLUMN     "bankName" TEXT,
ADD COLUMN     "followBranchId" TEXT,
ADD COLUMN     "iban" TEXT,
ADD COLUMN     "linkVisits" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "MarketerHoldRequest" ADD COLUMN     "branchId" TEXT,
ADD COLUMN     "offeredByBranch" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "MarketerChatMessage" (
    "id" TEXT NOT NULL,
    "marketerId" TEXT NOT NULL,
    "marketerEmployeeId" TEXT,
    "branchId" TEXT,
    "senderId" TEXT,
    "senderName" TEXT,
    "fromMarketer" BOOLEAN NOT NULL,
    "body" TEXT,
    "holdRequestId" TEXT,
    "clientId" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MarketerChatMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarketerWithdrawal" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "marketerId" TEXT NOT NULL,
    "marketerEmployeeId" TEXT,
    "requestedById" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "iban" TEXT NOT NULL,
    "bankName" TEXT,
    "note" TEXT,
    "status" "MarketerWithdrawalStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "payoutId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketerWithdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MarketerChatMessage_marketerId_marketerEmployeeId_createdAt_idx" ON "MarketerChatMessage"("marketerId", "marketerEmployeeId", "createdAt");

-- CreateIndex
CREATE INDEX "MarketerChatMessage_branchId_createdAt_idx" ON "MarketerChatMessage"("branchId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "MarketerWithdrawal_number_key" ON "MarketerWithdrawal"("number");

-- CreateIndex
CREATE UNIQUE INDEX "MarketerWithdrawal_payoutId_key" ON "MarketerWithdrawal"("payoutId");

-- CreateIndex
CREATE INDEX "MarketerWithdrawal_marketerId_createdAt_idx" ON "MarketerWithdrawal"("marketerId", "createdAt");

-- CreateIndex
CREATE INDEX "MarketerWithdrawal_status_createdAt_idx" ON "MarketerWithdrawal"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Booking_payToken_key" ON "Booking"("payToken");

-- CreateIndex
CREATE INDEX "Marketer_followBranchId_idx" ON "Marketer"("followBranchId");

-- AddForeignKey
ALTER TABLE "Marketer" ADD CONSTRAINT "Marketer_followBranchId_fkey" FOREIGN KEY ("followBranchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerChatMessage" ADD CONSTRAINT "MarketerChatMessage_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerChatMessage" ADD CONSTRAINT "MarketerChatMessage_marketerEmployeeId_fkey" FOREIGN KEY ("marketerEmployeeId") REFERENCES "MarketerEmployee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerChatMessage" ADD CONSTRAINT "MarketerChatMessage_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerChatMessage" ADD CONSTRAINT "MarketerChatMessage_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerChatMessage" ADD CONSTRAINT "MarketerChatMessage_holdRequestId_fkey" FOREIGN KEY ("holdRequestId") REFERENCES "MarketerHoldRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerWithdrawal" ADD CONSTRAINT "MarketerWithdrawal_marketerId_fkey" FOREIGN KEY ("marketerId") REFERENCES "Marketer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerWithdrawal" ADD CONSTRAINT "MarketerWithdrawal_marketerEmployeeId_fkey" FOREIGN KEY ("marketerEmployeeId") REFERENCES "MarketerEmployee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerWithdrawal" ADD CONSTRAINT "MarketerWithdrawal_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketerWithdrawal" ADD CONSTRAINT "MarketerWithdrawal_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "MarketerPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Marketers now work in the team app too (user decision 2026-12-15), with the same powers they hold in the cashier
-- program: every cashier marketer key (at either level) is copied as the team app's key. Nobody gains anything new.
CREATE OR REPLACE FUNCTION pg_temp.with_team_marketer(keys TEXT[]) RETURNS TEXT[] AS $$
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[]) FROM (
    SELECT unnest(keys) AS k
    UNION SELECT 'team:' || substr(p, 9) FROM unnest(keys) AS p
      WHERE p LIKE 'cashier:marketers.%'
        AND split_part(substr(p, 9), '@', 1) IN ('marketers.request', 'marketers.book_direct', 'marketers.print', 'marketers.collect')
  ) s;
$$ LANGUAGE sql IMMUTABLE;

UPDATE "JobType" SET "permissions" = pg_temp.with_team_marketer("permissions") WHERE "permissions"::TEXT LIKE '%cashier:marketers.%';
UPDATE "Rank" SET "permissions" = pg_temp.with_team_marketer("permissions") WHERE "permissions"::TEXT LIKE '%cashier:marketers.%';
UPDATE "User" SET "extraPermissions" = pg_temp.with_team_marketer("extraPermissions") WHERE "extraPermissions"::TEXT LIKE '%cashier:marketers.%';
UPDATE "User" SET "revokedPermissions" = pg_temp.with_team_marketer("revokedPermissions") WHERE "revokedPermissions"::TEXT LIKE '%cashier:marketers.%';
