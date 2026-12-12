-- Whoever makes a rank decides whether its holders can be put on trips as supervisors or drivers.
ALTER TABLE "Rank"
  ADD COLUMN "canSupervise" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "canDrive" BOOLEAN NOT NULL DEFAULT false;
