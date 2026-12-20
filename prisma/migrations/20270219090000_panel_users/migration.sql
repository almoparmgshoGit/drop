-- «مستخدمو لوحة التحكم» (user decision 2026-12-19): only people given a panel role enter the panel; ranks and jobs work
-- the cashier program and the team app. A panel role is a Rank with "panel" = true in the job-panel job, held as an
-- additional rank (UserRank).
ALTER TABLE "Rank" ADD COLUMN "panel" BOOLEAN NOT NULL DEFAULT false;

INSERT INTO "JobType" ("id", "name", "description", "tripRole", "permissions", "isSystem", "createdAt", "updatedAt")
VALUES ('job-panel', 'أدوار لوحة التحكم', 'أدوار من يدخل لوحة التحكم، تُدار من صفحة مستخدمي لوحة التحكم', 'NONE', '{}', true, now(), now())
ON CONFLICT ("id") DO NOTHING;

-- Nobody loses the panel on the day this ships: every rank whose holders work in the panel today gets a panel role with
-- the same panel permissions (the rank's and its job's keys without a program prefix), and its holders are given it.
-- Holding employees.manage there also brings managing the panel users.
WITH panel_keys AS (
  SELECT r."id", r."name",
         ARRAY(
           SELECT DISTINCT k FROM unnest(r."permissions" || j."permissions") AS k
           WHERE position(':' IN k) = 0
         ) AS keys
  FROM "Rank" r
  JOIN "JobType" j ON j."id" = r."jobId"
  WHERE r."role" <> 'ADMIN' AND r."panel" = false
),
held AS (
  SELECT p.* FROM panel_keys p
  WHERE cardinality(p.keys) > 0
    AND (
      EXISTS (SELECT 1 FROM "User" u WHERE u."rankId" = p."id" AND u."role" NOT IN ('PASSENGER', 'ADMIN'))
      OR EXISTS (SELECT 1 FROM "UserRank" ur JOIN "User" u ON u."id" = ur."userId" WHERE ur."rankId" = p."id" AND u."role" NOT IN ('PASSENGER', 'ADMIN'))
    )
)
INSERT INTO "Rank" ("id", "name", "description", "role", "jobId", "permissions", "panel", "isSystem", "createdAt", "updatedAt")
SELECT 'panel-' || h."id",
       'لوحة · ' || h."name",
       'أُنشئ تلقائيًا من صلاحيات اللوحة في رتبة «' || h."name" || '»',
       'STAFF',
       'job-panel',
       CASE WHEN 'employees.manage' = ANY (h.keys) OR 'employees.manage@city' = ANY (h.keys)
            THEN array_append(h.keys, 'panel.users') ELSE h.keys END,
       true, false, now(), now()
FROM held h
ON CONFLICT DO NOTHING;

-- Each employee gets one panel role: their primary rank's first, otherwise their earliest additional rank's.
INSERT INTO "UserRank" ("userId", "rankId", "assignedByName", "assignedAt")
SELECT u."id", 'panel-' || u."rankId", 'ترحيل تلقائي', now()
FROM "User" u
WHERE u."role" NOT IN ('PASSENGER', 'ADMIN') AND u."rankId" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "Rank" pr WHERE pr."id" = 'panel-' || u."rankId" AND pr."panel" = true)
ON CONFLICT DO NOTHING;

INSERT INTO "UserRank" ("userId", "rankId", "assignedByName", "assignedAt")
SELECT DISTINCT ON (ur."userId") ur."userId", 'panel-' || ur."rankId", 'ترحيل تلقائي', now()
FROM "UserRank" ur
JOIN "User" u ON u."id" = ur."userId"
WHERE u."role" NOT IN ('PASSENGER', 'ADMIN')
  AND EXISTS (SELECT 1 FROM "Rank" pr WHERE pr."id" = 'panel-' || ur."rankId" AND pr."panel" = true)
  AND NOT EXISTS (SELECT 1 FROM "UserRank" mine JOIN "Rank" mr ON mr."id" = mine."rankId" WHERE mine."userId" = ur."userId" AND mr."panel" = true)
ORDER BY ur."userId", ur."assignedAt"
ON CONFLICT DO NOTHING;
