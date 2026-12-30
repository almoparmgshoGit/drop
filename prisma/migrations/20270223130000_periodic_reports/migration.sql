-- «التقرير الدوري»: hand-entered figures of before the system, and each period's report as issued at its end.
CREATE TYPE "PeriodicReportType" AS ENUM ('WEEK', 'MONTH', 'QUARTER', 'YEAR');
CREATE TYPE "PeriodicHistoryKind" AS ENUM ('TRIP', 'TOTAL');

CREATE TABLE "PeriodicReportHistory" (
    "id" TEXT NOT NULL,
    "kind" "PeriodicHistoryKind" NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "cityId" TEXT,
    "branchId" TEXT,
    "code" TEXT,
    "destination" TEXT,
    "tripType" TEXT,
    "departureTime" TEXT,
    "trips" INTEGER NOT NULL DEFAULT 1,
    "losingTrips" INTEGER NOT NULL DEFAULT 0,
    "seatsPerTrip" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "revenue" DECIMAL(12,2) NOT NULL,
    "busCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "hotelCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "driverCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "adminCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "otherCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "uncollected" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedByName" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "voidedAt" TIMESTAMP(3),
    "voidedByName" TEXT,
    "voidReason" TEXT,
    CONSTRAINT "PeriodicReportHistory_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PeriodicReportHistory_fromDate_toDate_idx" ON "PeriodicReportHistory"("fromDate", "toDate");

CREATE TABLE "PeriodicReportIssue" (
    "id" TEXT NOT NULL,
    "type" "PeriodicReportType" NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "label" TEXT NOT NULL,
    "trips" INTEGER NOT NULL,
    "revenue" DECIMAL(14,2) NOT NULL,
    "costs" DECIMAL(14,2) NOT NULL,
    "net" DECIMAL(14,2) NOT NULL,
    "data" JSONB NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PeriodicReportIssue_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PeriodicReportIssue_type_fromDate_key" ON "PeriodicReportIssue"("type", "fromDate");
CREATE INDEX "PeriodicReportIssue_issuedAt_idx" ON "PeriodicReportIssue"("issuedAt");

-- Entering that history and editing the targets: a panel screen (the cashier and the team app have no reports page), given
-- to the panel roles that already close the accounts or confirm for the owner. Admins hold every permission.
UPDATE "Rank"
SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['periodic_report.manage']))
WHERE "panel" = true
  AND ("permissions" && ARRAY['owner.confirm', 'owner.confirm@city', 'closings.approve', 'closings.approve@city']);
