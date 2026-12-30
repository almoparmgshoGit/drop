-- قفل حساب الرحلة برقم سري, and the payment method on every paid trip-account line. Additive only.

-- CreateEnum
CREATE TYPE "TripAccountAccessKind" AS ENUM ('OPENED', 'OPENED_AS_MANAGER', 'FAILED', 'BLOCKED', 'DENIED', 'LOCKED', 'MEMBERS_CHANGED', 'UNLOCKED', 'PIN_SET');

-- CreateTable
CREATE TABLE "TripAccountLock" (
    "tripId" TEXT NOT NULL,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedById" TEXT NOT NULL,
    "lockedByName" TEXT,

    CONSTRAINT "TripAccountLock_pkey" PRIMARY KEY ("tripId")
);

-- CreateTable
CREATE TABLE "TripAccountLockMember" (
    "tripId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "addedByName" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "grantedUntil" TIMESTAMP(3),

    CONSTRAINT "TripAccountLockMember_pkey" PRIMARY KEY ("tripId", "userId")
);

-- CreateTable
CREATE TABLE "TripAccountPin" (
    "userId" TEXT NOT NULL,
    "pinHash" TEXT NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "blockedUntil" TIMESTAMP(3),
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "setById" TEXT NOT NULL,
    "setByName" TEXT,

    CONSTRAINT "TripAccountPin_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "TripAccountAccessLog" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "tripCode" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userName" TEXT,
    "kind" "TripAccountAccessKind" NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TripAccountAccessLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TripAccountLockMember_userId_idx" ON "TripAccountLockMember"("userId");

-- CreateIndex
CREATE INDEX "TripAccountAccessLog_tripId_createdAt_idx" ON "TripAccountAccessLog"("tripId", "createdAt");

-- CreateIndex
CREATE INDEX "TripAccountAccessLog_userId_createdAt_idx" ON "TripAccountAccessLog"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "TripAccountLock" ADD CONSTRAINT "TripAccountLock_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripAccountLockMember" ADD CONSTRAINT "TripAccountLockMember_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "TripAccountLock"("tripId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripAccountLockMember" ADD CONSTRAINT "TripAccountLockMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TripAccountPin" ADD CONSTRAINT "TripAccountPin_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "TripAccountEntry" ADD COLUMN "methodSetByName" TEXT, ADD COLUMN "methodSetAt" TIMESTAMP(3);

-- Who controls the locks: the general manager's role. Ranks and panel roles called «مدير عام» / «المدير العام» that already
-- see the trip accounts get the new key in each program they see them in, at the level they hold there. At branch level it
-- gives nothing (a one-branch general manager enters by number like anyone else); an admin and the owner need no key.
UPDATE "Rank" r
SET "permissions" = ARRAY(
  SELECT DISTINCT k FROM unnest(
    r."permissions" ||
    ARRAY(
      SELECT DISTINCT replace(replace(p, 'trip_accounts.view', 'trip_accounts.lock'), 'trip_accounts.manage', 'trip_accounts.lock')
      FROM unnest(r."permissions") AS p
      WHERE p IN (
        'trip_accounts.view', 'trip_accounts.view@city', 'trip_accounts.manage', 'trip_accounts.manage@city',
        'cashier:trip_accounts.view', 'cashier:trip_accounts.view@city', 'cashier:trip_accounts.manage', 'cashier:trip_accounts.manage@city',
        'team:trip_accounts.view', 'team:trip_accounts.view@city', 'team:trip_accounts.manage', 'team:trip_accounts.manage@city'
      )
    )
  ) AS k
)
WHERE r."role" <> 'ADMIN'
  AND (r."name" LIKE '%مدير عام%' OR r."name" LIKE '%المدير العام%')
  AND NOT (r."name" LIKE '%نائب%' OR r."name" LIKE '%مساعد%' OR r."name" LIKE '%سكرتير%');
