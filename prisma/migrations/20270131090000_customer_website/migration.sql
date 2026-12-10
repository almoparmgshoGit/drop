-- Customer website: booking edit requests, FAQ items, contact messages, and where each branch is on the map.

-- Branches: location for the website's branches section.
ALTER TABLE "Branch"
  ADD COLUMN "lat" DOUBLE PRECISION,
  ADD COLUMN "lng" DOUBLE PRECISION,
  ADD COLUMN "mapUrl" TEXT;

-- Booking edit requests: the customer asks, staff complete them with the panel's rebook.
CREATE TYPE "BookingEditRequestStatus" AS ENUM ('PENDING', 'DONE', 'REJECTED');

CREATE TABLE "BookingEditRequest" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "newTripId" TEXT NOT NULL,
    "seats" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "note" TEXT,
    "status" "BookingEditRequestStatus" NOT NULL DEFAULT 'PENDING',
    "priceDifference" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "staffNote" TEXT,
    "resolvedById" TEXT,
    "resolvedByName" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingEditRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BookingEditRequest_status_createdAt_idx" ON "BookingEditRequest"("status", "createdAt");
CREATE INDEX "BookingEditRequest_bookingId_idx" ON "BookingEditRequest"("bookingId");
CREATE INDEX "BookingEditRequest_newTripId_idx" ON "BookingEditRequest"("newTripId");

ALTER TABLE "BookingEditRequest" ADD CONSTRAINT "BookingEditRequest_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BookingEditRequest" ADD CONSTRAINT "BookingEditRequest_newTripId_fkey" FOREIGN KEY ("newTripId") REFERENCES "Trip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- FAQ items.
CREATE TABLE "FaqItem" (
    "id" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isPublished" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FaqItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FaqItem_isPublished_sortOrder_idx" ON "FaqItem"("isPublished", "sortOrder");

-- Contact messages.
CREATE TYPE "ContactMessageStatus" AS ENUM ('NEW', 'HANDLED');

CREATE TABLE "ContactMessage" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "userId" TEXT,
    "status" "ContactMessageStatus" NOT NULL DEFAULT 'NEW',
    "staffNote" TEXT,
    "handledById" TEXT,
    "handledByName" TEXT,
    "handledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContactMessage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContactMessage_number_key" ON "ContactMessage"("number");
CREATE INDEX "ContactMessage_status_createdAt_idx" ON "ContactMessage"("status", "createdAt");
CREATE INDEX "ContactMessage_userId_idx" ON "ContactMessage"("userId");

-- New permissions, given to the ranks that already do the matching work (admins hold every permission anyway).
UPDATE "Rank" SET "permissions" = array_append("permissions", 'bookings.edit_requests')
WHERE 'bookings.rebook' = ANY("permissions") AND NOT ('bookings.edit_requests' = ANY("permissions"));

UPDATE "Rank" SET "permissions" = array_append("permissions", 'website.faq')
WHERE 'settings.manage' = ANY("permissions") AND NOT ('website.faq' = ANY("permissions"));

UPDATE "Rank" SET "permissions" = array_append("permissions", 'website.messages')
WHERE ('complaints.manage' = ANY("permissions") OR 'chat.reply' = ANY("permissions")) AND NOT ('website.messages' = ANY("permissions"));
