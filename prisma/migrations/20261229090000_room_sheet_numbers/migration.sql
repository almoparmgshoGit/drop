-- A room can be planned before the hotel hands out its number: it is listed as «غرفة 1، 2…» (seq) until staff type the real one.
ALTER TABLE "HotelRoom" ADD COLUMN "numbered" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "HotelRoom" ADD COLUMN "seq" INTEGER;

-- The rooms already saved keep their numbers, and take their place on the sheet in number order.
UPDATE "HotelRoom" AS r
SET "seq" = ordered.position
FROM (
  SELECT "id", ROW_NUMBER() OVER (
    PARTITION BY "hotelBookingId"
    ORDER BY CASE WHEN "number" ~ '^[0-9]+$' THEN LPAD("number", 12, '0') ELSE "number" END
  ) AS position
  FROM "HotelRoom"
) AS ordered
WHERE r."id" = ordered."id";
