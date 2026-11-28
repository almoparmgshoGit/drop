-- The card's back, designed in the panel; null keeps the default back (the room's guests list).
ALTER TABLE "RoomCardTemplate" ADD COLUMN "back" JSONB;
