-- Per-trip hold window for seats offered from the waiting list; empty follows the settings.
ALTER TABLE "Trip" ADD COLUMN "waitlistOfferMinutes" INTEGER;
