-- Operations room: money a trip's supervisor collects on the bus (custody until handed to a cashier), and the room's command log.
CREATE TABLE "CrewCollection" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "holderId" TEXT NOT NULL,
    "holderName" TEXT,
    "method" "CollectionMethod" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "handedAt" TIMESTAMP(3),
    "handedById" TEXT,
    "handedByName" TEXT,
    "handedSessionId" TEXT,

    CONSTRAINT "CrewCollection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CrewCollection_amount_positive" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "CrewCollection_collectionId_key" ON "CrewCollection"("collectionId");
CREATE INDEX "CrewCollection_holderId_handedAt_idx" ON "CrewCollection"("holderId", "handedAt");
CREATE INDEX "CrewCollection_tripId_idx" ON "CrewCollection"("tripId");
CREATE INDEX "CrewCollection_createdAt_idx" ON "CrewCollection"("createdAt");

CREATE TABLE "TripOpsLog" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "detail" TEXT,
    "actorId" TEXT NOT NULL,
    "actorName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TripOpsLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TripOpsLog_tripId_createdAt_idx" ON "TripOpsLog"("tripId", "createdAt");
