-- «منطقة العوائل حتى الصف»: rows kept for families on one trip; null follows the bus or its vehicle type.
ALTER TABLE "Trip" ADD COLUMN "familyRows" INTEGER;
