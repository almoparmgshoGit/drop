-- Whose trips and operations an employee sees, and permissions held by a whole job.
CREATE TYPE "CityScope" AS ENUM ('OWN_CITY', 'CITIES', 'ALL');

ALTER TABLE "User"
  ADD COLUMN "cityScope" "CityScope" NOT NULL DEFAULT 'OWN_CITY',
  ADD COLUMN "scopeCities" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "JobType" ADD COLUMN "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Whoever saw every city's trips before (by holding «حجوزات كل الفروع») keeps seeing them all.
UPDATE "User" u SET "cityScope" = 'ALL'
WHERE u."role" = 'ADMIN'
   OR (u."role" <> 'PASSENGER'
       AND NOT ('bookings.all_branches' = ANY(COALESCE(u."revokedPermissions", ARRAY[]::TEXT[])))
       AND ('bookings.all_branches' = ANY(COALESCE(u."extraPermissions", ARRAY[]::TEXT[]))
            OR EXISTS (SELECT 1 FROM "Rank" r WHERE r."id" = u."rankId" AND 'bookings.all_branches' = ANY(r."permissions"))));

-- A job starts with what all of its ranks already share, and the ranks keep only what is theirs alone,
-- so no employee gains or loses anything.
UPDATE "JobType" j SET "permissions" = COALESCE((
  SELECT array_agg(s.p ORDER BY s.p) FROM (
    SELECT p FROM "Rank" r, unnest(r."permissions") AS p
    WHERE r."jobId" = j."id"
    GROUP BY p
    HAVING COUNT(DISTINCT r."id") = (SELECT COUNT(*) FROM "Rank" r2 WHERE r2."jobId" = j."id")
  ) s
), ARRAY[]::TEXT[])
WHERE NOT j."isSystem";

UPDATE "Rank" r SET "permissions" = ARRAY(SELECT p FROM unnest(r."permissions") AS p WHERE NOT (p = ANY(j."permissions")))
FROM "JobType" j
WHERE r."jobId" = j."id" AND NOT j."isSystem" AND cardinality(j."permissions") > 0;

-- Employees marked as supervisors or drivers take the supervisor's and the driver's job permissions; until now these were fixed.
UPDATE "JobType" SET "permissions" = ARRAY['crew.trips', 'crew.manifest', 'crew.board', 'crew.track', 'crew.status', 'crew.notify', 'crew.custody', 'crew.housing', 'radio.use']
WHERE "id" = 'job-supervisor' AND cardinality("permissions") = 0;
UPDATE "JobType" SET "permissions" = ARRAY['crew.trips', 'crew.manifest', 'crew.board', 'crew.track', 'crew.status', 'crew.custody', 'radio.use']
WHERE "id" = 'job-driver' AND cardinality("permissions") = 0;

-- Marketers' sign-ins get a job and a rank, so their permissions are edited like any other job's.
INSERT INTO "JobType" ("id", "name", "description", "tripRole", "permissions", "isSystem")
VALUES ('job-marketer', 'حسابات المسوّقين', 'حسابات دخول المسوّقين وموظفي شركات التسويق في برنامج الكاشير', 'NONE', ARRAY['marketers.request'], false)
ON CONFLICT DO NOTHING;

INSERT INTO "Rank" ("id", "name", "description", "role", "jobId", "permissions")
SELECT 'rank-marketer', 'مسوّق خارجي', 'رتبة حسابات المسوّقين', 'STAFF', j."id", ARRAY[]::TEXT[]
FROM "JobType" j WHERE j."id" = 'job-marketer'
ON CONFLICT DO NOTHING;

UPDATE "User" u SET
  "rankId" = 'rank-marketer',
  "extraPermissions" = array_remove(u."extraPermissions", 'marketers.request')
WHERE u."rankId" IS NULL
  AND EXISTS (SELECT 1 FROM "Rank" WHERE "id" = 'rank-marketer')
  AND (EXISTS (SELECT 1 FROM "Marketer" m WHERE m."userId" = u."id") OR EXISTS (SELECT 1 FROM "MarketerEmployee" e WHERE e."userId" = u."id"));
