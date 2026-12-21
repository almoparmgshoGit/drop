-- A line posted to a hotel is a payment of its bill unless marked as an addition (a fine, an extra service).
ALTER TABLE "TripAccountEntry" ADD COLUMN "hotelExtra" BOOLEAN NOT NULL DEFAULT false;

-- Old lines: paid now or in advance, or named as a payment (سداد), are payments; the rest (due at month end) stay additions.
UPDATE "TripAccountEntry" e
SET "hotelExtra" = true
FROM "AccountCategory" c
WHERE e."categoryId" = c."id"
  AND e."chargedTo" = 'HOTEL'
  AND e."settlement" = 'DUE_MONTH_END'
  AND c."name" NOT LIKE '%سداد%';
