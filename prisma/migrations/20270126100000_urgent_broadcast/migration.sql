-- «بث عاجل»: an urgent message from operations to the crews, with each recipient's delivery and confirmation.
CREATE TYPE "UrgentBroadcastScope" AS ENUM ('TODAY', 'TRIP', 'BRANCH');
CREATE TYPE "UrgentBroadcastRoles" AS ENUM ('ALL', 'SUPERVISORS', 'DRIVERS');

CREATE TABLE "UrgentBroadcast" (
    "id" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "priority" TEXT NOT NULL DEFAULT 'HIGH',
    "scope" "UrgentBroadcastScope" NOT NULL,
    "roles" "UrgentBroadcastRoles" NOT NULL DEFAULT 'ALL',
    "tripId" TEXT,
    "branchId" TEXT,
    "scopeLabel" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "senderName" TEXT NOT NULL,
    "lastSentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sendCount" INTEGER NOT NULL DEFAULT 1,
    "closedAt" TIMESTAMP(3),
    "closedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UrgentBroadcast_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "UrgentBroadcastReceipt" (
    "id" TEXT NOT NULL,
    "broadcastId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userName" TEXT NOT NULL,
    "phone" TEXT,
    "crewRole" TEXT NOT NULL,
    "tripId" TEXT,
    "tripCode" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "acknowledgedAt" TIMESTAMP(3),

    CONSTRAINT "UrgentBroadcastReceipt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "UrgentBroadcast_createdAt_idx" ON "UrgentBroadcast"("createdAt");
CREATE INDEX "UrgentBroadcast_closedAt_lastSentAt_idx" ON "UrgentBroadcast"("closedAt", "lastSentAt");
CREATE UNIQUE INDEX "UrgentBroadcastReceipt_broadcastId_userId_key" ON "UrgentBroadcastReceipt"("broadcastId", "userId");
CREATE INDEX "UrgentBroadcastReceipt_userId_acknowledgedAt_idx" ON "UrgentBroadcastReceipt"("userId", "acknowledgedAt");

ALTER TABLE "UrgentBroadcastReceipt" ADD CONSTRAINT "UrgentBroadcastReceipt_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "UrgentBroadcast"("id") ON DELETE CASCADE ON UPDATE CASCADE;
