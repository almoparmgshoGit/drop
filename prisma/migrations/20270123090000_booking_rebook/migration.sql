-- Editing a whole booking (trip, kind, travellers, price) from the panel: given to the ranks that already register and edit bookings.
UPDATE "Rank" SET "permissions" = array_append("permissions", 'bookings.rebook')
WHERE 'bookings.create' = ANY("permissions") AND 'bookings.edit' = ANY("permissions") AND NOT ('bookings.rebook' = ANY("permissions"));
