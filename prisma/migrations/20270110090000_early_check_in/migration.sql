-- Early check-in: the first night of a hotel stay at a special rate the company pays the hotel (customers never see it).
ALTER TABLE "Hotel" ADD COLUMN "earlyCheckInRate" DECIMAL(10,2);
ALTER TABLE "HotelBooking" ADD COLUMN "earlyCheckIn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "HotelBooking" ADD COLUMN "earlyCheckInRate" DECIMAL(10,2);
ALTER TABLE "StayBooking" ADD COLUMN "earlyCheckIn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "StayBooking" ADD COLUMN "earlyCheckInCost" DECIMAL(10,2);
