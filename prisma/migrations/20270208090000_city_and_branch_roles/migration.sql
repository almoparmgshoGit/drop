-- Ready-made roles of the city cash boxes system («نظام الصناديق الهرمي»), from the client's role table:
--   الكاشير: his own box; sells, refunds, hands his box to the branch (rank «كاشير», unchanged).
--   أمين صندوق الفرع: the branch box and its cashier boxes; opens cashier boxes, receives handovers, expenses, custodies,
--     remits to the city box.
--   مدير فرع: the same, plus his branch's staff and bookings.
--   مدير المدينة (الوكيل): every box, branch and trip of his city; receives branch remittances, funds branches, city
--     expenses, approves what is above a branch's limit.
--   أمين صندوق المدينة: runs the city box: receives, counts, funds, city expenses, remits to the owner.
--   المالك: the admin account, which holds everything.
-- Each rank is SET to exactly the permissions of its duties (user decision 2026-12-13: the old ranks held many unrelated
-- ones), in the CASHIER PROGRAM ONLY: every employee works from the cashier program, and only those given a panel
-- permission (another rank, or management) enter the panel. Personal additions and removals on an employee stay as they
-- are. The jobs of these ranks hold no permissions of their own. Which city a city rank works on is set in «إدارة المدن» (the city's staff).

CREATE OR REPLACE FUNCTION pg_temp.cashier_only(keys TEXT[]) RETURNS TEXT[] AS $$
  SELECT array_agg(DISTINCT 'cashier:' || k ORDER BY 'cashier:' || k) FROM unnest(keys) AS k;
$$ LANGUAGE sql IMMUTABLE;


-- Branch roles: the job and its ranks, made again only if they are missing (by id or by name).
INSERT INTO "JobType" ("id", "name", "description", "tripRole", "isSystem")
SELECT 'job-branch', 'موظفو الفروع', 'العمل على كاونتر الفرع: الحجز والتحصيل والصندوق', 'NONE', false
WHERE NOT EXISTS (SELECT 1 FROM "JobType" WHERE "id" = 'job-branch' OR "name" = 'موظفو الفروع');

INSERT INTO "Rank" ("id", "name", "description", "role", "jobId", "permissions")
SELECT r.id, r.name, r.description, 'STAFF', j."id", ARRAY[]::TEXT[]
FROM (VALUES
  ('rank-branch-manager', 'مدير فرع', 'يدير فرعه: موظفيه وصندوقه وحجوزاته، ويورّد لصندوق المدينة ويستلم تمويلها'),
  ('rank-branch-cashier', 'أمين صندوق', 'أمين صندوق الفرع: يفتح صناديق الكاشير ويستلم تسليماتهم، والمصاريف والعهد، والتوريد لصندوق المدينة'),
  ('rank-branch-clerk', 'موظف حجوزات فرع', 'يسجل الحجوزات والباقات ويحصّل قيمتها في فرعه')
) AS r(id, name, description)
CROSS JOIN LATERAL (SELECT "id" FROM "JobType" WHERE "id" = 'job-branch' OR "name" = 'موظفو الفروع' ORDER BY ("id" = 'job-branch') DESC LIMIT 1) j
WHERE NOT EXISTS (SELECT 1 FROM "Rank" x WHERE x."id" = r.id OR x."name" = r.name);

UPDATE "Rank" SET "permissions" = pg_temp.cashier_only(ARRAY[
  'trips.view', 'bookings.view', 'bookings.list', 'bookings.create', 'bookings.price_override', 'bookings.edit', 'bookings.cancel',
  'cancellations.review', 'manifests.view', 'hotels.view', 'packages.view', 'customers.view', 'invoices.view',
  'cash.view', 'cash.operate', 'custody.issue', 'custody.settle', 'collections.view', 'collections.collect',
  'expenses.view', 'expenses.manage', 'remittances.view', 'remittances.create', 'branches.view'
]) WHERE "id" = 'rank-branch-manager';

UPDATE "Rank" SET "permissions" = pg_temp.cashier_only(ARRAY[
  'bookings.view', 'cash.view', 'cash.operate', 'custody.issue', 'custody.settle', 'collections.view', 'collections.collect',
  'invoices.view', 'expenses.view', 'expenses.manage', 'remittances.view', 'remittances.create', 'branches.view'
]) WHERE "id" = 'rank-branch-cashier';

UPDATE "Rank" SET "permissions" = pg_temp.cashier_only(ARRAY[
  'trips.view', 'bookings.view', 'bookings.list', 'bookings.create', 'bookings.edit', 'manifests.view', 'hotels.view', 'packages.view',
  'cash.view', 'collections.view', 'collections.collect', 'invoices.view', 'customers.view', 'branches.view'
]) WHERE "id" = 'rank-branch-clerk';

-- City roles: a new job «إدارة المدن» with the city manager and the city box treasurer.
INSERT INTO "JobType" ("id", "name", "description", "tripRole", "isSystem")
SELECT 'job-city', 'إدارة المدن', 'إدارة مدينة وصندوقها: استلام توريدات فروعها وتمويلها ومصاريفها والتوريد للمالك', 'NONE', false
WHERE NOT EXISTS (SELECT 1 FROM "JobType" WHERE "id" = 'job-city' OR "name" = 'إدارة المدن');

INSERT INTO "Rank" ("id", "name", "description", "role", "jobId", "permissions")
SELECT r.id, r.name, r.description, 'STAFF', j."id", ARRAY[]::TEXT[]
FROM (VALUES
  ('rank-city-manager', 'مدير مدينة (الوكيل)', 'يرى كل صناديق وفروع ورحلات مدينته: يستلم توريدات الفروع ويموّلها، ومصاريف المدينة، ويعتمد ما فوق حد الفرع'),
  ('rank-city-treasurer', 'أمين صندوق المدينة', 'يشغّل صندوق المدينة: يستلم توريدات الفروع ويعدّها، ويموّل الفروع، ومصاريف المدينة، ويورّد للمالك')
) AS r(id, name, description)
CROSS JOIN LATERAL (SELECT "id" FROM "JobType" WHERE "id" = 'job-city' OR "name" = 'إدارة المدن' ORDER BY ("id" = 'job-city') DESC LIMIT 1) j
WHERE NOT EXISTS (SELECT 1 FROM "Rank" x WHERE x."id" = r.id OR x."name" = r.name);

UPDATE "Rank" SET "permissions" = pg_temp.cashier_only(ARRAY[
  'cities.view', 'city_box.view', 'city_box.operate', 'city_box.expenses',
  'expenses.view', 'expenses.approve_city', 'remittances.view', 'intercity.view', 'city_closing.view',
  'cash.view', 'cash.all_branches', 'finance.all_branches', 'branches.view',
  'trips.view', 'bookings.view', 'bookings.list', 'manifests.view', 'collections.view', 'custody.settle'
]) WHERE "id" = 'rank-city-manager';

UPDATE "Rank" SET "permissions" = pg_temp.cashier_only(ARRAY[
  'cities.view', 'city_box.view', 'city_box.operate', 'city_box.expenses',
  'expenses.view', 'remittances.view', 'intercity.view', 'cash.view', 'cash.all_branches', 'branches.view'
]) WHERE "id" = 'rank-city-treasurer';

-- The cashier: his own box in the cashier program only — sells, refunds, hands his box to the branch, trip expenses.
INSERT INTO "JobType" ("id", "name", "description", "tripRole", "isSystem")
SELECT 'job-cashier', 'كاشير', 'موظف الحجوزات في برنامج الكاشير', 'NONE', false
WHERE NOT EXISTS (SELECT 1 FROM "JobType" WHERE "id" = 'job-cashier' OR "name" = 'كاشير');

INSERT INTO "Rank" ("id", "name", "description", "role", "jobId", "permissions")
SELECT 'rank-cashier', 'كاشير', 'صندوقه فقط: البيع والاسترداد وتسليم صندوقه للفرع ومصروف الرحلة', 'STAFF', j."id", ARRAY[]::TEXT[]
FROM (SELECT "id" FROM "JobType" WHERE "id" = 'job-cashier' OR "name" = 'كاشير' ORDER BY ("id" = 'job-cashier') DESC LIMIT 1) j
WHERE NOT EXISTS (SELECT 1 FROM "Rank" x WHERE x."id" = 'rank-cashier' OR x."name" = 'كاشير');

UPDATE "Rank" SET "permissions" = ARRAY[
  'cashier:trips.view', 'cashier:bookings.view', 'cashier:bookings.list', 'cashier:bookings.create', 'cashier:bookings.edit',
  'cashier:bookings.cancel', 'cashier:manifests.view', 'cashier:customers.view', 'cashier:invoices.view',
  'cashier:hotels.view', 'cashier:packages.view', 'cashier:cash.view', 'cashier:cash.operate',
  'cashier:collections.view', 'cashier:collections.collect', 'cashier:marketers.view', 'cashier:marketers.custody'
] WHERE "id" = 'rank-cashier';

-- Nothing comes from the jobs of these ranks: the rank alone says what its holders do.
UPDATE "JobType" SET "permissions" = ARRAY[]::TEXT[] WHERE "id" IN ('job-branch', 'job-city', 'job-cashier');
