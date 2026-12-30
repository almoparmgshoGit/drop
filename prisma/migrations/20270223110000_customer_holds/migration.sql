-- «معلّق للعميل» and «طلبات الإيداع في المحفظة». Additive only: no existing row changes but the role grants and the untouched
-- notification wording at the end.

ALTER TYPE "CollectionMethod" ADD VALUE IF NOT EXISTS 'ONLINE';

CREATE TYPE "CustomerHoldSource" AS ENUM ('EDIT', 'CANCELLATION', 'TICKET', 'TRIP_CANCELLED', 'STAY', 'REFUND_MOVED');
CREATE TYPE "CustomerHoldStatus" AS ENUM ('HELD', 'REQUESTED', 'SETTLED');
CREATE TYPE "CustomerHoldMoveKind" AS ENUM ('CASH', 'ORIGINAL', 'WALLET');
CREATE TYPE "WalletDepositStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

ALTER TABLE "Booking" ADD COLUMN "heldForCustomer" DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE "BookingCollection" ADD COLUMN "carriedBookingId" TEXT;

-- An edit moves a payment with two mirrored rows; every other collection stays above zero.
ALTER TABLE "BookingCollection" DROP CONSTRAINT "BookingCollection_amount_positive";
ALTER TABLE "BookingCollection" ADD CONSTRAINT "BookingCollection_amount_positive"
  CHECK ("amount" > 0 OR ("carriedBookingId" IS NOT NULL AND "amount" <> 0));

CREATE TABLE "WalletDepositRequest" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "status" "WalletDepositStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(10,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT,
    "customerPhone" TEXT,
    "bookingReferences" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "bookingId" TEXT,
    "stayBookingId" TEXT,
    "branchId" TEXT,
    "cityId" TEXT,
    "requiredLevel" INTEGER NOT NULL DEFAULT 1,
    "requestedById" TEXT NOT NULL,
    "requestedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,

    CONSTRAINT "WalletDepositRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WalletDepositRequest_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "WalletDepositRequest_not_own" CHECK ("decidedById" IS NULL OR "decidedById" <> "requestedById")
);

CREATE TABLE "CustomerHold" (
    "id" TEXT NOT NULL,
    "source" "CustomerHoldSource" NOT NULL,
    "status" "CustomerHoldStatus" NOT NULL DEFAULT 'HELD',
    "bookingId" TEXT,
    "stayBookingId" TEXT,
    "groupReference" TEXT,
    "branchId" TEXT,
    "cityId" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "remaining" DECIMAL(10,2) NOT NULL,
    "note" TEXT,
    "createdById" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestId" TEXT,

    CONSTRAINT "CustomerHold_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerHold_amounts" CHECK ("amount" > 0 AND "remaining" >= 0 AND "remaining" <= "amount")
);

CREATE TABLE "CustomerHoldMove" (
    "id" TEXT NOT NULL,
    "holdId" TEXT NOT NULL,
    "kind" "CustomerHoldMoveKind" NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "reference" TEXT,
    "branchId" TEXT,
    "requestId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerHoldMove_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerHoldMove_amount_positive" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "WalletDepositRequest_number_key" ON "WalletDepositRequest"("number");
CREATE INDEX "WalletDepositRequest_status_createdAt_idx" ON "WalletDepositRequest"("status", "createdAt");
CREATE INDEX "WalletDepositRequest_branchId_status_idx" ON "WalletDepositRequest"("branchId", "status");
CREATE INDEX "WalletDepositRequest_customerId_idx" ON "WalletDepositRequest"("customerId");
CREATE INDEX "CustomerHold_bookingId_idx" ON "CustomerHold"("bookingId");
CREATE INDEX "CustomerHold_stayBookingId_idx" ON "CustomerHold"("stayBookingId");
CREATE INDEX "CustomerHold_status_createdAt_idx" ON "CustomerHold"("status", "createdAt");
CREATE INDEX "CustomerHold_requestId_idx" ON "CustomerHold"("requestId");
CREATE INDEX "CustomerHold_branchId_status_idx" ON "CustomerHold"("branchId", "status");
CREATE INDEX "CustomerHoldMove_holdId_idx" ON "CustomerHoldMove"("holdId");

ALTER TABLE "CustomerHold" ADD CONSTRAINT "CustomerHold_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CustomerHold" ADD CONSTRAINT "CustomerHold_stayBookingId_fkey" FOREIGN KEY ("stayBookingId") REFERENCES "StayBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CustomerHold" ADD CONSTRAINT "CustomerHold_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "WalletDepositRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CustomerHoldMove" ADD CONSTRAINT "CustomerHoldMove_holdId_fkey" FOREIGN KEY ("holdId") REFERENCES "CustomerHold"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The branch manager approves the deposits of their branch, and the city manager those of their city's branches.
UPDATE "Rank" SET "permissions" = ARRAY(
  SELECT DISTINCT unnest("permissions" || ARRAY['wallet.deposit_approve', 'cashier:wallet.deposit_approve', 'team:wallet.deposit_approve'])
) WHERE "id" IN ('rank-branch-manager', 'panel-rank-branch-manager');
UPDATE "Rank" SET "permissions" = ARRAY(
  SELECT DISTINCT unnest("permissions" || ARRAY['wallet.deposit_approve@city', 'cashier:wallet.deposit_approve@city', 'team:wallet.deposit_approve@city'])
) WHERE "id" IN ('rank-city-manager', 'panel-rank-city-manager');

-- A cancellation no longer promises the wallet. Only a wording nobody edited changes; an edited one is left as it is.
UPDATE "NotificationTemplate" SET "body" = 'تم إلغاء الحجز {{bookingReference}}. المعاد إلى محفظتك: {{refundAmount}}، والمحفوظ لك لدى الفرع حتى تُحدد طريقة رده: {{heldAmount}}. {{reviewNote}}'
  WHERE "event" = 'BOOKING_CANCELLED' AND "body" = 'تم إلغاء الحجز {{bookingReference}}. المبلغ المسترد إلى محفظتك: {{refundAmount}}. {{reviewNote}}';
UPDATE "NotificationTemplate" SET "body" = 'تم إلغاء تذكرة {{passengerName}} في الحجز {{bookingReference}}، وبقية التذاكر سارية. المعاد إلى محفظتك: {{refundAmount}}، وإلى وسيلة الدفع الأصلية: {{amount}}، والمحفوظ لك لدى الفرع حتى تُحدد طريقة رده: {{heldAmount}}. {{reviewNote}}'
  WHERE "event" = 'TICKET_CANCELLED' AND "body" = 'تم إلغاء تذكرة {{passengerName}} في الحجز {{bookingReference}}، وبقية التذاكر سارية. المسترد إلى محفظتك: {{refundAmount}}، وإلى وسيلة الدفع الأصلية: {{amount}}. {{reviewNote}}';
UPDATE "NotificationTemplate" SET "body" = 'تم إلغاء حجز السكن {{bookingReference}} في {{hotelName}}. المعاد إلى محفظتك: {{refundAmount}}، والمحفوظ لك لدى الفرع حتى تُحدد طريقة رده: {{heldAmount}}. {{reviewNote}}'
  WHERE "event" = 'STAY_CANCELLED' AND "body" = 'تم إلغاء حجز السكن {{bookingReference}} في {{hotelName}}. المبلغ المسترد إلى محفظتك: {{refundAmount}}. {{reviewNote}}';
UPDATE "NotificationTemplate" SET "body" = 'نعتذر، أُلغيت رحلة {{origin}} ← {{destination}} يوم {{departureDate}}. عن الحجز {{bookingReference}}: المعاد إلى محفظتك {{refundAmount}}، والمحفوظ لك لدى الفرع حتى تُحدد طريقة رده {{heldAmount}}.'
  WHERE "event" = 'TRIP_CANCELLED' AND "body" = 'نعتذر، أُلغيت رحلة {{origin}} ← {{destination}} يوم {{departureDate}}. المبلغ المسترد إلى محفظتك عن الحجز {{bookingReference}}: {{refundAmount}}.';
