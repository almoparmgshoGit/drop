-- A vehicle links to a settings vehicle type and may leave its singles range to that type (or to the settings).
-- Existing vehicles keep the range they have as their own until the office links them to a type and clears it.
ALTER TABLE "Bus" ADD COLUMN "vehicleTypeId" TEXT;
ALTER TABLE "Bus" ALTER COLUMN "singlesFromSeat" DROP NOT NULL, ALTER COLUMN "singlesFromSeat" DROP DEFAULT;
ALTER TABLE "Bus" ALTER COLUMN "singlesToSeat" DROP NOT NULL, ALTER COLUMN "singlesToSeat" DROP DEFAULT;
