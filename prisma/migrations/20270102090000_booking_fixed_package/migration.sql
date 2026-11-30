-- A trip on a fixed package also sells as an ordinary trip, so the booking records the package it was sold as.
ALTER TABLE "Booking" ADD COLUMN "packageId" TEXT;

CREATE INDEX "Booking_packageId_idx" ON "Booking"("packageId");

ALTER TABLE "Booking" ADD CONSTRAINT "Booking_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "Package"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Until now every booking on a package's trip was a package booking: the outbound row, and the return row of the same journey.
UPDATE "Booking" b SET "packageId" = t."packageId"
FROM "Trip" t
WHERE b."tripId" = t."id" AND t."packageId" IS NOT NULL AND b."customPackageId" IS NULL AND b."packageId" IS NULL;

UPDATE "Booking" r SET "packageId" = o."packageId"
FROM "Booking" o
WHERE r."packageId" IS NULL AND r."customPackageId" IS NULL AND o."packageId" IS NOT NULL
  AND r."groupReference" IS NOT NULL AND r."groupReference" = o."groupReference" AND r."id" <> o."id";
