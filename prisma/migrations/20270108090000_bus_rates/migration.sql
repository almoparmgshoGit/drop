-- A bus's own rent table, and whether a trip's rent was typed in by hand.
CREATE TABLE "BusRate" (
    "id" TEXT NOT NULL,
    "busId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "price" DECIMAL(10,2),
    "roundTripPrice" DECIMAL(10,2),
    CONSTRAINT "BusRate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BusRate_busId_origin_destination_key" ON "BusRate"("busId", "origin", "destination");
ALTER TABLE "BusRate" ADD CONSTRAINT "BusRate_busId_fkey" FOREIGN KEY ("busId") REFERENCES "Bus"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Trip" ADD COLUMN "busRentManual" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Trip" ADD COLUMN "busRentRoundTotal" DECIMAL(10,2);

-- A rent already on a trip that is not its office's contract price was typed in, so the tables never replace it.
UPDATE "Trip" t SET "busRentManual" = true
WHERE t."busRentalPrice" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "Bus" b JOIN "BusOfficeRate" r ON r."officeId" = b."officeId"
    WHERE b."id" = t."busId" AND r."origin" = trim(t."origin") AND r."destination" = trim(t."destination") AND r."price" = t."busRentalPrice"
  );
