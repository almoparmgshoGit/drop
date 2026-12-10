-- «إسناد التحصيل»: the employee responsible for collecting a booking journey's remaining (set on every record of the
-- journey). Assignment moves no money: whoever collects still takes it into their own box.
ALTER TABLE "Booking" ADD COLUMN "collectionAssigneeId" TEXT;
ALTER TABLE "Booking" ADD COLUMN "collectionAssigneeName" TEXT;
ALTER TABLE "Booking" ADD COLUMN "collectionAssignedById" TEXT;
ALTER TABLE "Booking" ADD COLUMN "collectionAssignedByName" TEXT;
ALTER TABLE "Booking" ADD COLUMN "collectionAssignedAt" TIMESTAMP(3);
ALTER TABLE "Booking" ADD COLUMN "collectionAssignNote" TEXT;
CREATE INDEX "Booking_collectionAssigneeId_idx" ON "Booking"("collectionAssigneeId");
CREATE INDEX "Booking_collectionAssignedById_idx" ON "Booking"("collectionAssignedById");
CREATE INDEX "Booking_collectionAssignedAt_idx" ON "Booking"("collectionAssignedAt");

-- The accounts behind the copied names (the names stay as the record of the time; a removed account clears the link).
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_collectionAssigneeId_fkey" FOREIGN KEY ("collectionAssigneeId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_collectionAssignedById_fkey" FOREIGN KEY ("collectionAssignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
