-- Advertising banners on the app home screen, and the booking each one's reward went to.
CREATE TYPE "BannerTarget" AS ENUM ('TRIP', 'PACKAGE', 'PACKAGES', 'INCLUSIVE_TRIPS');
CREATE TYPE "BannerReward" AS ENUM ('NONE', 'PERCENT', 'FIXED', 'POINTS', 'PROMO_CREDIT');

CREATE TABLE "HomeBanner" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "ctaLabel" TEXT,
    "translations" JSONB,
    "imageUrl" TEXT NOT NULL,
    "target" "BannerTarget" NOT NULL,
    "tripId" TEXT,
    "packageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "filters" JSONB NOT NULL DEFAULT '{}',
    "rewardType" "BannerReward" NOT NULL DEFAULT 'NONE',
    "rewardValue" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "creditValidDays" INTEGER,
    "perUserLimit" INTEGER DEFAULT 1,
    "maxUses" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "viewCount" INTEGER NOT NULL DEFAULT 0,
    "clickCount" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HomeBanner_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HomeBanner_isActive_endsAt_idx" ON "HomeBanner"("isActive", "endsAt");

ALTER TABLE "Booking" ADD COLUMN "bannerId" TEXT;
CREATE INDEX "Booking_bannerId_idx" ON "Booking"("bannerId");
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_bannerId_fkey" FOREIGN KEY ("bannerId") REFERENCES "HomeBanner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
