-- A room card design can be for private rooms only, shared rooms only, or both (null).
ALTER TABLE "RoomCardTemplate" ADD COLUMN "roomType" "RoomType";

DROP INDEX IF EXISTS "RoomCardTemplate_hotelId_isActive_idx";
CREATE INDEX "RoomCardTemplate_hotelId_roomType_isActive_idx" ON "RoomCardTemplate"("hotelId", "roomType", "isActive");
