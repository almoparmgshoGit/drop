-- «صندوق المدينة»: cities own their branches' money and their trips. Each city has a city box with its own append-only
-- ledger; transfers (CashRemittance) move cash branch → city → owner/bank and city → branch. Every existing branch and trip
-- goes under ينبع. No money row is written: the city box starts at 0 and branch drawers are untouched.

-- ───────────── 1. Enums ─────────────

-- AlterEnum (the new values are not used in this migration)
ALTER TYPE "CashMovementType" ADD VALUE 'CITY_FUNDING_IN';
ALTER TYPE "CashMovementType" ADD VALUE 'CITY_TRANSFER_OUT';

-- CreateEnum
CREATE TYPE "CityKind" AS ENUM ('OWNED', 'FRANCHISE');

-- CreateEnum
CREATE TYPE "CityStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "CommissionMode" AS ENUM ('PERCENT', 'PER_SEAT');

-- CreateEnum
CREATE TYPE "CityStaffRole" AS ENUM ('MANAGER', 'TREASURER');

-- CreateEnum
CREATE TYPE "CashBoxLevel" AS ENUM ('CITY', 'BRANCH', 'CASHIER');

-- CreateEnum
CREATE TYPE "CashBoxStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "CashTransferKind" AS ENUM ('BRANCH_TO_OWNER', 'BRANCH_TO_CITY', 'BRANCH_TO_BANK', 'CITY_TO_OWNER', 'CITY_TO_BANK', 'CITY_TO_BRANCH');

-- CreateEnum
CREATE TYPE "CityBoxEntryType" AS ENUM ('TRANSFER_IN', 'TRANSFER_OUT', 'TRANSFER_RETURN', 'EXPENSE_PAYMENT', 'EXPENSE_REVERSAL', 'COUNT_SHORTAGE', 'COUNT_SURPLUS', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT');

-- CreateEnum
CREATE TYPE "ExpenseStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ExpenseApprover" AS ENUM ('BRANCH_TREASURER', 'CITY_MANAGER', 'OWNER');

-- CreateEnum
CREATE TYPE "ExpenseItemKind" AS ENUM ('TRIP', 'GENERAL');

-- CreateEnum
CREATE TYPE "IntercityDueStatus" AS ENUM ('OPEN', 'SETTLED');

-- ───────────── 2. City, and ينبع ─────────────

-- CreateTable
CREATE TABLE "City" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "CityKind" NOT NULL DEFAULT 'OWNED',
    "status" "CityStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "intercityCommissionMode" "CommissionMode" NOT NULL DEFAULT 'PERCENT',
    "intercityCommissionValue" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "salesPercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "marketingMonthly" DECIMAL(12,2) NOT NULL DEFAULT 500,
    "setupFeeTotal" DECIMAL(12,2) NOT NULL DEFAULT 15000,
    "setupInstalment" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "setupStartMonth" TEXT,
    "officeRentMonthly" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "transferSeq" INTEGER NOT NULL DEFAULT 0,
    "boxPolicy" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "City_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "City_name_key" ON "City"("name");

-- CreateIndex
CREATE UNIQUE INDEX "City_code_key" ON "City"("code");

INSERT INTO "City" ("id", "name", "code", "kind", "updatedAt")
VALUES ('city-yanbu', 'ينبع', 'YNB', 'OWNED', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

-- ───────────── 3. Branch → city (all existing branches under ينبع) ─────────────

-- AlterTable
ALTER TABLE "Branch" ADD COLUMN "boxPolicy" JSONB,
ADD COLUMN "cityId" TEXT NOT NULL DEFAULT 'city-yanbu';

-- CreateIndex
CREATE INDEX "Branch_cityId_idx" ON "Branch"("cityId");

-- AddForeignKey
ALTER TABLE "Branch" ADD CONSTRAINT "Branch_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The free-text city is left as it is (the operational scope reads it); branches whose text names another city are listed for review.
DO $$
DECLARE
  b RECORD;
BEGIN
  FOR b IN SELECT "name", "city" FROM "Branch" WHERE "city" IS NOT NULL AND btrim("city") <> '' AND btrim("city") <> 'ينبع' LOOP
    RAISE NOTICE 'Branch "%" (city text "%") was put under ينبع; review its city.', b."name", b."city";
  END LOOP;
END $$;

-- ───────────── 4. Trip → owner city ─────────────

-- AlterTable
ALTER TABLE "Trip" ADD COLUMN "ownerCityId" TEXT NOT NULL DEFAULT 'city-yanbu';

-- CreateIndex
CREATE INDEX "Trip_ownerCityId_departureTime_idx" ON "Trip"("ownerCityId", "departureTime");

-- AddForeignKey
ALTER TABLE "Trip" ADD CONSTRAINT "Trip_ownerCityId_fkey" FOREIGN KEY ("ownerCityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ───────────── 5. Booking: selling city and cashier drawer ─────────────

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN "sellingCityId" TEXT,
ADD COLUMN "cashierSessionId" TEXT;

-- CreateIndex
CREATE INDEX "Booking_sellingCityId_idx" ON "Booking"("sellingCityId");

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_sellingCityId_fkey" FOREIGN KEY ("sellingCityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

UPDATE "Booking" b SET "sellingCityId" = br."cityId" FROM "Branch" br WHERE b."branchId" = br."id";

UPDATE "Booking" b SET "cashierSessionId" = m."sessionId"
FROM (
  SELECT DISTINCT ON ("bookingId") "bookingId", "sessionId" FROM "CashMovement"
  WHERE "type" = 'BOOKING_RECEIPT' AND "bookingId" IS NOT NULL
  ORDER BY "bookingId", "createdAt"
) m
WHERE m."bookingId" = b."id";

-- ───────────── 6. CashRemittance becomes the transfer register (التحويلات) ─────────────

-- AlterTable
ALTER TABLE "CashRemittance" ALTER COLUMN "branchId" DROP NOT NULL,
ADD COLUMN "kind" "CashTransferKind" NOT NULL DEFAULT 'BRANCH_TO_OWNER',
ADD COLUMN "serial" TEXT,
ADD COLUMN "cityId" TEXT,
ADD COLUMN "fromBoxId" TEXT,
ADD COLUMN "toBoxId" TEXT,
ADD COLUMN "toBranchId" TEXT,
ADD COLUMN "receivedSessionId" TEXT,
ADD COLUMN "shortageCustodyId" TEXT,
ADD COLUMN "reversesId" TEXT,
ADD COLUMN "reason" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "CashRemittance_serial_key" ON "CashRemittance"("serial");

-- CreateIndex
CREATE UNIQUE INDEX "CashRemittance_shortageCustodyId_key" ON "CashRemittance"("shortageCustodyId");

-- CreateIndex
CREATE INDEX "CashRemittance_cityId_createdAt_idx" ON "CashRemittance"("cityId", "createdAt");

-- CreateIndex
CREATE INDEX "CashRemittance_kind_status_idx" ON "CashRemittance"("kind", "status");

-- CreateIndex
CREATE INDEX "CashRemittance_toBranchId_status_idx" ON "CashRemittance"("toBranchId", "status");

-- AddForeignKey
ALTER TABLE "CashRemittance" ADD CONSTRAINT "CashRemittance_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "CashRemittance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Allowed: cityId is not frozen by the guard yet.
UPDATE "CashRemittance" r SET "cityId" = b."cityId" FROM "Branch" b WHERE r."branchId" = b."id";

-- A remittance is never deleted, and what was declared never changes; nor where it goes, its serial or what it reverses.
CREATE OR REPLACE FUNCTION "guard_cash_remittance"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CashRemittance cannot be deleted';
  END IF;
  IF NEW."branchId" IS DISTINCT FROM OLD."branchId"
     OR NEW."method" IS DISTINCT FROM OLD."method"
     OR NEW."amount" IS DISTINCT FROM OLD."amount"
     OR NEW."fromDate" IS DISTINCT FROM OLD."fromDate"
     OR NEW."toDate" IS DISTINCT FROM OLD."toDate"
     OR NEW."createdById" IS DISTINCT FROM OLD."createdById"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."serial" IS DISTINCT FROM OLD."serial"
     OR NEW."fromBoxId" IS DISTINCT FROM OLD."fromBoxId"
     OR NEW."toBoxId" IS DISTINCT FROM OLD."toBoxId"
     OR NEW."toBranchId" IS DISTINCT FROM OLD."toBranchId"
     OR NEW."reversesId" IS DISTINCT FROM OLD."reversesId"
     OR (OLD."cityId" IS NOT NULL AND NEW."cityId" IS DISTINCT FROM OLD."cityId") THEN
    RAISE EXCEPTION 'What a CashRemittance declared cannot change';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ───────────── 7. Additional ranks, city staff, cash boxes ─────────────

-- CreateTable
CREATE TABLE "UserRank" (
    "userId" TEXT NOT NULL,
    "rankId" TEXT NOT NULL,
    "assignedByName" TEXT,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserRank_pkey" PRIMARY KEY ("userId","rankId")
);

-- CreateIndex
CREATE INDEX "UserRank_rankId_idx" ON "UserRank"("rankId");

-- AddForeignKey
ALTER TABLE "UserRank" ADD CONSTRAINT "UserRank_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserRank" ADD CONSTRAINT "UserRank_rankId_fkey" FOREIGN KEY ("rankId") REFERENCES "Rank"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "CityStaff" (
    "cityId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "CityStaffRole" NOT NULL DEFAULT 'TREASURER',
    "assignedByName" TEXT,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CityStaff_pkey" PRIMARY KEY ("cityId","userId")
);

-- CreateIndex
CREATE INDEX "CityStaff_userId_idx" ON "CityStaff"("userId");

-- AddForeignKey
ALTER TABLE "CityStaff" ADD CONSTRAINT "CityStaff_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CityStaff" ADD CONSTRAINT "CityStaff_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "CashBox" (
    "id" TEXT NOT NULL,
    "level" "CashBoxLevel" NOT NULL,
    "name" TEXT NOT NULL,
    "cityId" TEXT NOT NULL,
    "branchId" TEXT,
    "holderId" TEXT,
    "parentId" TEXT,
    "responsibleId" TEXT,
    "cashCap" DECIMAL(12,2),
    "spendLimit" DECIMAL(12,2),
    "dailyLimit" DECIMAL(12,2),
    "status" "CashBoxStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashBox_pkey" PRIMARY KEY ("id"),
    -- A branch or cashier box belongs to a branch; a cashier box names its cashier.
    CONSTRAINT "CashBox_level_shape" CHECK (
      ("level" = 'CITY')
      OR ("level" = 'BRANCH' AND "branchId" IS NOT NULL)
      OR ("level" = 'CASHIER' AND "branchId" IS NOT NULL AND "holderId" IS NOT NULL)
    ),
    CONSTRAINT "CashBox_limits_positive" CHECK (
      ("cashCap" IS NULL OR "cashCap" >= 0) AND ("spendLimit" IS NULL OR "spendLimit" >= 0) AND ("dailyLimit" IS NULL OR "dailyLimit" >= 0)
    )
);

-- CreateIndex
CREATE INDEX "CashBox_cityId_level_idx" ON "CashBox"("cityId", "level");

-- CreateIndex
CREATE INDEX "CashBox_branchId_idx" ON "CashBox"("branchId");

-- CreateIndex
CREATE INDEX "CashBox_parentId_idx" ON "CashBox"("parentId");

-- One city box per city, one box per branch, one box per cashier in a branch.
CREATE UNIQUE INDEX "CashBox_one_city" ON "CashBox"("cityId") WHERE "level" = 'CITY';
CREATE UNIQUE INDEX "CashBox_one_branch" ON "CashBox"("branchId") WHERE "level" = 'BRANCH';
CREATE UNIQUE INDEX "CashBox_one_cashier" ON "CashBox"("branchId", "holderId") WHERE "level" = 'CASHIER';

-- AddForeignKey
ALTER TABLE "CashBox" ADD CONSTRAINT "CashBox_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashBox" ADD CONSTRAINT "CashBox_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashBox" ADD CONSTRAINT "CashBox_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "CashBox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashBox" ADD CONSTRAINT "CashBox_responsibleId_fkey" FOREIGN KEY ("responsibleId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The city box of ينبع, and a box per existing branch under it. Cashier boxes are made when a cashier's box is first opened.
INSERT INTO "CashBox" ("id", "level", "name", "cityId", "updatedAt")
VALUES ('box-city-yanbu', 'CITY', 'صندوق ينبع', 'city-yanbu', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

INSERT INTO "CashBox" ("id", "level", "name", "cityId", "branchId", "parentId", "responsibleId", "updatedAt")
SELECT gen_random_uuid()::text, 'BRANCH', 'صندوق ' || b."name", b."cityId", b."id", 'box-city-yanbu', b."managerId", CURRENT_TIMESTAMP
FROM "Branch" b
WHERE NOT EXISTS (SELECT 1 FROM "CashBox" x WHERE x."level" = 'BRANCH' AND x."branchId" = b."id");

-- ───────────── 8. The city box ledger and its counts (append-only) ─────────────

-- CreateTable
CREATE TABLE "CityBoxEntry" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "boxId" TEXT NOT NULL,
    "cityId" TEXT NOT NULL,
    "type" "CityBoxEntryType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "delta" DECIMAL(12,2) NOT NULL,
    "remittanceId" TEXT,
    "generalExpenseId" TEXT,
    "countId" TEXT,
    "reversesId" TEXT,
    "reason" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CityBoxEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CityBoxEntry_amount_delta" CHECK ("amount" > 0 AND ("delta" = "amount" OR "delta" = -"amount"))
);

-- CreateIndex
CREATE UNIQUE INDEX "CityBoxEntry_number_key" ON "CityBoxEntry"("number");

-- CreateIndex
CREATE INDEX "CityBoxEntry_boxId_createdAt_idx" ON "CityBoxEntry"("boxId", "createdAt");

-- CreateIndex
CREATE INDEX "CityBoxEntry_cityId_createdAt_idx" ON "CityBoxEntry"("cityId", "createdAt");

-- CreateIndex
CREATE INDEX "CityBoxEntry_remittanceId_idx" ON "CityBoxEntry"("remittanceId");

-- CreateIndex
CREATE INDEX "CityBoxEntry_generalExpenseId_idx" ON "CityBoxEntry"("generalExpenseId");

-- AddForeignKey
ALTER TABLE "CityBoxEntry" ADD CONSTRAINT "CityBoxEntry_boxId_fkey" FOREIGN KEY ("boxId") REFERENCES "CashBox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CityBoxEntry" ADD CONSTRAINT "CityBoxEntry_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "CityBoxCount" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "boxId" TEXT NOT NULL,
    "cityId" TEXT NOT NULL,
    "expected" DECIMAL(12,2) NOT NULL,
    "counted" DECIMAL(12,2) NOT NULL,
    "difference" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "custodyId" TEXT,
    "countedById" TEXT NOT NULL,
    "countedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CityBoxCount_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CityBoxCount_adds_up" CHECK ("counted" >= 0 AND "difference" = "counted" - "expected")
);

-- CreateIndex
CREATE UNIQUE INDEX "CityBoxCount_number_key" ON "CityBoxCount"("number");

-- CreateIndex
CREATE UNIQUE INDEX "CityBoxCount_custodyId_key" ON "CityBoxCount"("custodyId");

-- CreateIndex
CREATE INDEX "CityBoxCount_boxId_createdAt_idx" ON "CityBoxCount"("boxId", "createdAt");

-- AddForeignKey
ALTER TABLE "CityBoxCount" ADD CONSTRAINT "CityBoxCount_boxId_fkey" FOREIGN KEY ("boxId") REFERENCES "CashBox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CityBoxCount" ADD CONSTRAINT "CityBoxCount_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "reject_city_box_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "CityBoxEntry_append_only"
BEFORE UPDATE OR DELETE ON "CityBoxEntry"
FOR EACH ROW EXECUTE FUNCTION "reject_city_box_change"();

CREATE TRIGGER "CityBoxCount_append_only"
BEFORE UPDATE OR DELETE ON "CityBoxCount"
FOR EACH ROW EXECUTE FUNCTION "reject_city_box_change"();

-- Entries and counts go only on the city's own CITY box.
CREATE FUNCTION "reject_entry_off_city_box"() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "CashBox" WHERE "id" = NEW."boxId" AND "level" = 'CITY' AND "cityId" = NEW."cityId") THEN
    RAISE EXCEPTION 'City box entries belong on the city''s CITY box';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "CityBoxEntry_city_box_only"
BEFORE INSERT ON "CityBoxEntry"
FOR EACH ROW EXECUTE FUNCTION "reject_entry_off_city_box"();

CREATE TRIGGER "CityBoxCount_city_box_only"
BEFORE INSERT ON "CityBoxCount"
FOR EACH ROW EXECUTE FUNCTION "reject_entry_off_city_box"();

-- ───────────── 9. Expense items, and the expense's box, city and approval ─────────────

-- CreateTable
CREATE TABLE "ExpenseItem" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "GeneralExpenseCategory" NOT NULL DEFAULT 'OTHER',
    "kind" "ExpenseItemKind" NOT NULL DEFAULT 'GENERAL',
    "box" "CashBoxLevel" NOT NULL DEFAULT 'BRANCH',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpenseItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ExpenseItem_name_key" ON "ExpenseItem"("name");

-- Trip items (رحلة) are paid from the cashier's box and tied to a trip; general items (عام) never from a cashier box.
INSERT INTO "ExpenseItem" ("id", "name", "category", "kind", "box", "sortOrder", "createdByName") VALUES
  (gen_random_uuid()::text, 'وقود الرحلة', 'OTHER', 'TRIP', 'CASHIER', 1, 'النظام'),
  (gen_random_uuid()::text, 'رسوم وتصاريح الطريق', 'GOVERNMENT', 'TRIP', 'CASHIER', 2, 'النظام'),
  (gen_random_uuid()::text, 'ماء ووجبات الركاب', 'HOSPITALITY', 'TRIP', 'CASHIER', 3, 'النظام'),
  (gen_random_uuid()::text, 'مصروف مشرف الرحلة', 'OTHER', 'TRIP', 'CASHIER', 4, 'النظام'),
  (gen_random_uuid()::text, 'إصلاح طارئ أثناء الرحلة', 'MAINTENANCE', 'TRIP', 'CASHIER', 5, 'النظام'),
  (gen_random_uuid()::text, 'إيجار المكتب', 'OFFICE_RENT', 'GENERAL', 'BRANCH', 6, 'النظام'),
  (gen_random_uuid()::text, 'كهرباء وماء', 'UTILITIES', 'GENERAL', 'BRANCH', 7, 'النظام'),
  (gen_random_uuid()::text, 'ضيافة المكتب', 'HOSPITALITY', 'GENERAL', 'BRANCH', 8, 'النظام'),
  (gen_random_uuid()::text, 'قرطاسية ومطبوعات', 'SUPPLIES', 'GENERAL', 'BRANCH', 9, 'النظام'),
  (gen_random_uuid()::text, 'تسويق المدينة', 'MARKETING', 'GENERAL', 'CITY', 10, 'النظام')
ON CONFLICT ("name") DO NOTHING;

-- AlterTable
ALTER TABLE "GeneralExpense" ADD COLUMN "itemId" TEXT,
ADD COLUMN "cityId" TEXT,
ADD COLUMN "boxId" TEXT,
ADD COLUMN "status" "ExpenseStatus" NOT NULL DEFAULT 'APPROVED',
ADD COLUMN "approver" "ExpenseApprover",
ADD COLUMN "spentById" TEXT,
ADD COLUMN "spentByName" TEXT,
ADD COLUMN "approvedById" TEXT,
ADD COLUMN "approvedByName" TEXT,
ADD COLUMN "approvedAt" TIMESTAMP(3),
ADD COLUMN "rejectedByName" TEXT,
ADD COLUMN "rejectedAt" TIMESTAMP(3),
ADD COLUMN "rejectReason" TEXT,
ADD COLUMN "serial" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "GeneralExpense_serial_key" ON "GeneralExpense"("serial");

-- CreateIndex
CREATE INDEX "GeneralExpense_cityId_spentOn_idx" ON "GeneralExpense"("cityId", "spentOn");

-- CreateIndex
CREATE INDEX "GeneralExpense_status_idx" ON "GeneralExpense"("status");

-- AddForeignKey
ALTER TABLE "GeneralExpense" ADD CONSTRAINT "GeneralExpense_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "ExpenseItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GeneralExpense" ADD CONSTRAINT "GeneralExpense_boxId_fkey" FOREIGN KEY ("boxId") REFERENCES "CashBox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

UPDATE "GeneralExpense" g SET "cityId" = b."cityId" FROM "Branch" b WHERE g."branchId" = b."id";

-- ───────────── 10. Inter-city dues and city closings ─────────────

-- CreateTable
CREATE TABLE "IntercityDue" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "bookingId" TEXT NOT NULL,
    "sellingCityId" TEXT NOT NULL,
    "owningCityId" TEXT NOT NULL,
    "sellingBranchId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "seats" INTEGER NOT NULL DEFAULT 0,
    "commission" DECIMAL(12,2) NOT NULL,
    "due" DECIMAL(12,2) NOT NULL,
    "month" TEXT NOT NULL,
    "status" "IntercityDueStatus" NOT NULL DEFAULT 'OPEN',
    "closingId" TEXT,
    "reversesId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntercityDue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IntercityDue_number_key" ON "IntercityDue"("number");

-- CreateIndex
CREATE INDEX "IntercityDue_sellingCityId_month_idx" ON "IntercityDue"("sellingCityId", "month");

-- CreateIndex
CREATE INDEX "IntercityDue_owningCityId_month_idx" ON "IntercityDue"("owningCityId", "month");

-- CreateIndex
CREATE INDEX "IntercityDue_bookingId_idx" ON "IntercityDue"("bookingId");

-- AddForeignKey
ALTER TABLE "IntercityDue" ADD CONSTRAINT "IntercityDue_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntercityDue" ADD CONSTRAINT "IntercityDue_sellingCityId_fkey" FOREIGN KEY ("sellingCityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntercityDue" ADD CONSTRAINT "IntercityDue_owningCityId_fkey" FOREIGN KEY ("owningCityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A due is never deleted; only its status (OPEN → SETTLED) and its closing (set once) may change.
CREATE FUNCTION "guard_intercity_due"() RETURNS trigger AS $$
DECLARE
  probe "IntercityDue"%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IntercityDue cannot be deleted';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT (OLD."status" = 'OPEN' AND NEW."status" = 'SETTLED') THEN
    RAISE EXCEPTION 'An IntercityDue can only go from OPEN to SETTLED';
  END IF;
  IF NEW."closingId" IS DISTINCT FROM OLD."closingId" AND OLD."closingId" IS NOT NULL THEN
    RAISE EXCEPTION 'An IntercityDue''s closing is set once';
  END IF;
  probe := NEW;
  probe."status" := OLD."status";
  probe."closingId" := OLD."closingId";
  IF probe IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'IntercityDue is append-only';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "IntercityDue_guard"
BEFORE UPDATE OR DELETE ON "IntercityDue"
FOR EACH ROW EXECUTE FUNCTION "guard_intercity_due"();

-- CreateTable
CREATE TABLE "CityClosing" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "cityId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "figures" JSONB NOT NULL,
    "sales" DECIMAL(14,2) NOT NULL,
    "expenses" DECIMAL(14,2) NOT NULL,
    "net" DECIMAL(14,2) NOT NULL,
    "dueToOwner" DECIMAL(14,2) NOT NULL,
    "note" TEXT,
    "approvedById" TEXT NOT NULL,
    "approvedByName" TEXT,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ownerApprovedById" TEXT,
    "ownerApprovedByName" TEXT,
    "ownerApprovedAt" TIMESTAMP(3),
    "voidedAt" TIMESTAMP(3),
    "voidedByName" TEXT,
    "voidReason" TEXT,

    CONSTRAINT "CityClosing_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CityClosing_number_key" ON "CityClosing"("number");

-- CreateIndex
CREATE INDEX "CityClosing_cityId_month_idx" ON "CityClosing"("cityId", "month");

-- One live (not voided) closing per city and month.
CREATE UNIQUE INDEX "CityClosing_one_live" ON "CityClosing"("cityId", "month") WHERE "voidedAt" IS NULL;

-- AddForeignKey
ALTER TABLE "CityClosing" ADD CONSTRAINT "CityClosing_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "CityClosingAdjustment" (
    "id" TEXT NOT NULL,
    "closingId" TEXT NOT NULL,
    "line" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "approvedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CityClosingAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CityClosingAdjustment_closingId_idx" ON "CityClosingAdjustment"("closingId");

-- AddForeignKey
ALTER TABLE "CityClosingAdjustment" ADD CONSTRAINT "CityClosingAdjustment_closingId_fkey" FOREIGN KEY ("closingId") REFERENCES "CityClosing"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER "CityClosingAdjustment_append_only"
BEFORE UPDATE OR DELETE ON "CityClosingAdjustment"
FOR EACH ROW EXECUTE FUNCTION "reject_city_box_change"();

-- ───────────── 11. Permissions: nobody who works company-wide today loses access ─────────────

-- Every city, the boxes tree and the expense settings: whoever reached every branch's money, and head-office employees.
UPDATE "Rank" SET "permissions" = "permissions" || ARRAY(
  SELECT k FROM unnest(ARRAY['cities.all', 'cash.overview', 'expense_settings.manage']::text[]) AS k WHERE NOT (k = ANY("Rank"."permissions")))
WHERE NOT (ARRAY['cities.all', 'cash.overview', 'expense_settings.manage']::text[] <@ "permissions")
  AND ('owner.confirm' = ANY("permissions") OR 'finance.all_branches' = ANY("permissions") OR 'cash.all_branches' = ANY("permissions"));

UPDATE "JobType" SET "permissions" = "permissions" || ARRAY(
  SELECT k FROM unnest(ARRAY['cities.all', 'cash.overview', 'expense_settings.manage']::text[]) AS k WHERE NOT (k = ANY("JobType"."permissions")))
WHERE NOT (ARRAY['cities.all', 'cash.overview', 'expense_settings.manage']::text[] <@ "permissions")
  AND ('owner.confirm' = ANY("permissions") OR 'finance.all_branches' = ANY("permissions") OR 'cash.all_branches' = ANY("permissions"));

UPDATE "User" SET "extraPermissions" = "extraPermissions" || ARRAY(
  SELECT k FROM unnest(ARRAY['cities.all', 'cash.overview', 'expense_settings.manage']::text[]) AS k WHERE NOT (k = ANY("User"."extraPermissions")))
WHERE "role" IN ('STAFF', 'DRIVER')
  AND NOT (ARRAY['cities.all', 'cash.overview', 'expense_settings.manage']::text[] <@ "extraPermissions")
  AND ("branchId" IS NULL OR 'owner.confirm' = ANY("extraPermissions") OR 'finance.all_branches' = ANY("extraPermissions") OR 'cash.all_branches' = ANY("extraPermissions"));

-- The owner's city powers.
UPDATE "Rank" SET "permissions" = "permissions" || ARRAY(
  SELECT k FROM unnest(ARRAY['city_box.view', 'city_box.operate', 'city_box.expenses', 'expenses.approve_city', 'expenses.approve_owner', 'city_closing.view', 'city_closing.approve', 'intercity.view', 'cities.view', 'cities.manage', 'cash.reverse']::text[]) AS k
  WHERE NOT (k = ANY("Rank"."permissions")))
WHERE 'owner.confirm' = ANY("permissions");

UPDATE "JobType" SET "permissions" = "permissions" || ARRAY(
  SELECT k FROM unnest(ARRAY['city_box.view', 'city_box.operate', 'city_box.expenses', 'expenses.approve_city', 'expenses.approve_owner', 'city_closing.view', 'city_closing.approve', 'intercity.view', 'cities.view', 'cities.manage', 'cash.reverse']::text[]) AS k
  WHERE NOT (k = ANY("JobType"."permissions")))
WHERE 'owner.confirm' = ANY("permissions");

UPDATE "User" SET "extraPermissions" = "extraPermissions" || ARRAY(
  SELECT k FROM unnest(ARRAY['city_box.view', 'city_box.operate', 'city_box.expenses', 'expenses.approve_city', 'expenses.approve_owner', 'city_closing.view', 'city_closing.approve', 'intercity.view', 'cities.view', 'cities.manage', 'cash.reverse']::text[]) AS k
  WHERE NOT (k = ANY("User"."extraPermissions")))
WHERE "role" IN ('STAFF', 'DRIVER') AND 'owner.confirm' = ANY("extraPermissions");

-- Whoever sees the remittances sees the city box.
UPDATE "Rank" SET "permissions" = array_append("permissions", 'city_box.view')
WHERE 'remittances.view' = ANY("permissions") AND NOT ('city_box.view' = ANY("permissions"));

UPDATE "JobType" SET "permissions" = array_append("permissions", 'city_box.view')
WHERE 'remittances.view' = ANY("permissions") AND NOT ('city_box.view' = ANY("permissions"));

UPDATE "User" SET "extraPermissions" = array_append("extraPermissions", 'city_box.view')
WHERE "role" IN ('STAFF', 'DRIVER') AND 'remittances.view' = ANY("extraPermissions") AND NOT ('city_box.view' = ANY("extraPermissions"));

-- ───────────── 12. Box policy defaults ─────────────

-- The global default; a city's boxPolicy overrides it, and a branch's boxPolicy overrides its city's (null: inherit).
-- No limit is set and nothing is required, so every expense goes through as today until the owner changes the rules.
INSERT INTO "Setting" ("key", "value", "updatedAt")
VALUES ('cashBoxPolicy', '{"cashierTripExpensesAllowed":true,"cashierTripRequired":false,"cashierOpenTripsOnly":false,"cashierNoGeneral":false,"cashierSingleLimit":null,"cashierDailyLimit":null,"cashierInvoiceAbove":null,"cashierAboveApprover":"BRANCH_TREASURER","branchSpendLimit":null,"branchInvoiceAbove":null,"citySpendLimit":null,"cityInvoiceAbove":null}', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
