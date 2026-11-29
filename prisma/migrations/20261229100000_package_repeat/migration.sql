-- A fixed package can repeat weekly, monthly or yearly on one weekday: the trips leaving on it are put on the package.
CREATE TYPE "PackageRepeat" AS ENUM ('NONE', 'WEEKLY', 'MONTHLY', 'YEARLY');

ALTER TABLE "Package" ADD COLUMN "repeatEvery" "PackageRepeat" NOT NULL DEFAULT 'NONE';
ALTER TABLE "Package" ADD COLUMN "repeatWeekday" INTEGER;
ALTER TABLE "Package" ADD COLUMN "repeatWeekOfMonth" INTEGER;
ALTER TABLE "Package" ADD COLUMN "repeatMonth" INTEGER;
ALTER TABLE "Package" ADD COLUMN "repeatSkipTripIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
