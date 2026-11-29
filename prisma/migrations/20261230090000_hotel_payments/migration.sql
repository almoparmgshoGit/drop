-- Payments to a hotel against a check-in month, recorded from the hotels' statement like the bus offices' payments.
CREATE TABLE "HotelPayment" (
    "id" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "method" TEXT NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "paidAt" DATE NOT NULL,
    "createdById" TEXT,
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HotelPayment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HotelPayment_hotelId_month_idx" ON "HotelPayment"("hotelId", "month");

ALTER TABLE "HotelPayment" ADD CONSTRAINT "HotelPayment_hotelId_fkey" FOREIGN KEY ("hotelId") REFERENCES "Hotel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
