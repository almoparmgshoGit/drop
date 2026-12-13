-- «فرعه / مدينته» (user decision 2026-12-13, backend/docs/branch-scope-plan.md): every permission works on the employee's
-- own branch only; a permission held at city level is stored with the suffix "@city" after its stored key
-- ("cashier:bookings.view@city", "collections.collect@city"). The old «all branches» keys are removed: whoever held one
-- gets the permissions it used to widen at city level instead, in the same program, for the keys they actually hold
-- (nothing new is granted). User.cityScope / scopeCities are no longer read: an employee whose scope was not their own
-- city gets their bookings / trips / manifests keys at city level. The columns stay (unused).
--
-- Old key -> the permissions it widened (each turned into "<key>@city" when held), same list as SCOPE_KEYS in
-- src/common/utils/permission-scope.util.ts:
--   bookings.all_branches -> bookings.view, bookings.list, bookings.create, bookings.price_override, bookings.edit,
--       bookings.rebook, bookings.edit_requests, bookings.unboard, bookings.cancel, bookings.manage_records, bookings.delete,
--       bookings.export, bookings.compensate, cancellations.review, cancellations.approve, manifests.view,
--       manifests.inventory, customers.view, customers.list, hotels.view, hotels.book, data.print, marketers.view
--   cash.all_branches -> cash.view, cash.operate, cash.overview, cash.reverse, custody.issue, custody.settle,
--       collections.view, collections.collect, collections.assign, remittances.view, remittances.create,
--       remittances.match, invoices.view, expenses.view
--   finance.all_branches -> dashboard.view, analytics.view, analytics.export, closings.view, closings.approve,
--       expenses.view, expenses.manage, fixed_expenses.view, fixed_expenses.manage, fixed_expenses.pay, performance.view,
--       payments.view, refunds.execute, cancellations.review, cancellations.approve, companies.view, companies.manage,
--       supplier_requests.view, supplier_requests.manage, invoices.view, tax.view, trip_accounts.view, trip_accounts.manage
--   vouchers.all_branches -> vouchers.view, vouchers.create, vouchers.approve, vouchers.post, vouchers.void,
--       companies.view, companies.manage
--   hr.all_branches -> hr.view, hr.salaries, hr.manage, hr.delete, leaves.approve, leaves.manage, attendance.view,
--       attendance.manage, advances.approve, deductions.manage, payroll.prepare, payroll.approve, payroll.pay,
--       settlements.manage, employees.view, employees.manage
--   branches.all -> branches.view (given at city level even when not held: branches.all opened the branches page),
--       branches.staff, performance.view, employees.view, employees.manage
--   User.cityScope CITIES / ALL -> bookings.*, trips.*, manifests.* (held ones) as personal additions at city level.
-- owner.confirm stays a permission (the owner's confirmations) but no longer means «every branch».
-- Safe to run again: it only acts on rows still holding an old key, and adding "@city" twice changes nothing.

CREATE OR REPLACE FUNCTION pg_temp.scope_map() RETURNS TABLE (widener TEXT, key TEXT, always BOOLEAN) AS $$
  SELECT m.widener, m.key, m.always FROM (VALUES
    ('bookings.all_branches', 'bookings.view', false), ('bookings.all_branches', 'bookings.list', false),
    ('bookings.all_branches', 'bookings.create', false), ('bookings.all_branches', 'bookings.price_override', false),
    ('bookings.all_branches', 'bookings.edit', false), ('bookings.all_branches', 'bookings.rebook', false),
    ('bookings.all_branches', 'bookings.edit_requests', false), ('bookings.all_branches', 'bookings.unboard', false),
    ('bookings.all_branches', 'bookings.cancel', false), ('bookings.all_branches', 'bookings.manage_records', false),
    ('bookings.all_branches', 'bookings.delete', false), ('bookings.all_branches', 'bookings.export', false),
    ('bookings.all_branches', 'bookings.compensate', false), ('bookings.all_branches', 'cancellations.review', false),
    ('bookings.all_branches', 'cancellations.approve', false), ('bookings.all_branches', 'manifests.view', false),
    ('bookings.all_branches', 'manifests.inventory', false), ('bookings.all_branches', 'customers.view', false),
    ('bookings.all_branches', 'customers.list', false), ('bookings.all_branches', 'hotels.view', false),
    ('bookings.all_branches', 'hotels.book', false), ('bookings.all_branches', 'data.print', false),
    ('bookings.all_branches', 'marketers.view', false),

    ('cash.all_branches', 'cash.view', false), ('cash.all_branches', 'cash.operate', false),
    ('cash.all_branches', 'cash.overview', false), ('cash.all_branches', 'cash.reverse', false),
    ('cash.all_branches', 'custody.issue', false), ('cash.all_branches', 'custody.settle', false),
    ('cash.all_branches', 'collections.view', false), ('cash.all_branches', 'collections.collect', false),
    ('cash.all_branches', 'collections.assign', false), ('cash.all_branches', 'remittances.view', false),
    ('cash.all_branches', 'remittances.create', false), ('cash.all_branches', 'remittances.match', false),
    ('cash.all_branches', 'invoices.view', false), ('cash.all_branches', 'expenses.view', false),

    ('finance.all_branches', 'dashboard.view', false), ('finance.all_branches', 'analytics.view', false),
    ('finance.all_branches', 'analytics.export', false), ('finance.all_branches', 'closings.view', false),
    ('finance.all_branches', 'closings.approve', false), ('finance.all_branches', 'expenses.view', false),
    ('finance.all_branches', 'expenses.manage', false), ('finance.all_branches', 'fixed_expenses.view', false),
    ('finance.all_branches', 'fixed_expenses.manage', false), ('finance.all_branches', 'fixed_expenses.pay', false),
    ('finance.all_branches', 'performance.view', false), ('finance.all_branches', 'payments.view', false),
    ('finance.all_branches', 'refunds.execute', false), ('finance.all_branches', 'cancellations.review', false),
    ('finance.all_branches', 'cancellations.approve', false), ('finance.all_branches', 'companies.view', false),
    ('finance.all_branches', 'companies.manage', false), ('finance.all_branches', 'supplier_requests.view', false),
    ('finance.all_branches', 'supplier_requests.manage', false), ('finance.all_branches', 'invoices.view', false),
    ('finance.all_branches', 'tax.view', false), ('finance.all_branches', 'trip_accounts.view', false),
    ('finance.all_branches', 'trip_accounts.manage', false),

    ('vouchers.all_branches', 'vouchers.view', false), ('vouchers.all_branches', 'vouchers.create', false),
    ('vouchers.all_branches', 'vouchers.approve', false), ('vouchers.all_branches', 'vouchers.post', false),
    ('vouchers.all_branches', 'vouchers.void', false), ('vouchers.all_branches', 'companies.view', false),
    ('vouchers.all_branches', 'companies.manage', false),

    ('hr.all_branches', 'hr.view', false), ('hr.all_branches', 'hr.salaries', false), ('hr.all_branches', 'hr.manage', false),
    ('hr.all_branches', 'hr.delete', false), ('hr.all_branches', 'leaves.approve', false),
    ('hr.all_branches', 'leaves.manage', false), ('hr.all_branches', 'attendance.view', false),
    ('hr.all_branches', 'attendance.manage', false), ('hr.all_branches', 'advances.approve', false),
    ('hr.all_branches', 'deductions.manage', false), ('hr.all_branches', 'payroll.prepare', false),
    ('hr.all_branches', 'payroll.approve', false), ('hr.all_branches', 'payroll.pay', false),
    ('hr.all_branches', 'settlements.manage', false), ('hr.all_branches', 'employees.view', false),
    ('hr.all_branches', 'employees.manage', false),

    ('branches.all', 'branches.view', true), ('branches.all', 'branches.staff', false),
    ('branches.all', 'performance.view', false), ('branches.all', 'employees.view', false),
    ('branches.all', 'employees.manage', false)
  ) AS m(widener, key, always);
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION pg_temp.prefixes() RETURNS TABLE (p TEXT) AS $$
  SELECT x FROM (VALUES (''), ('cashier:'), ('team:')) AS v(x);
$$ LANGUAGE sql IMMUTABLE;

-- Every old key as stored in any program.
CREATE OR REPLACE FUNCTION pg_temp.old_stored() RETURNS TEXT[] AS $$
  SELECT array_agg(DISTINCT pr.p || m.widener) FROM pg_temp.prefixes() pr CROSS JOIN pg_temp.scope_map() m;
$$ LANGUAGE sql IMMUTABLE;

-- arr with the old keys gone and, for each old key found in wideners (same program), the related keys found in held
-- (at either level) put in arr at city level; a related key already in arr at branch level is replaced by its city form.
CREATE OR REPLACE FUNCTION pg_temp.widen(arr TEXT[], wideners TEXT[], held TEXT[]) RETURNS TEXT[] AS $$
  WITH hits AS (
    SELECT DISTINCT pr.p || m.key AS k
    FROM pg_temp.prefixes() pr
    JOIN pg_temp.scope_map() m ON (pr.p || m.widener) = ANY(wideners)
    WHERE m.always OR (pr.p || m.key) = ANY(held) OR (pr.p || m.key || '@city') = ANY(held)
  )
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::TEXT[]) FROM (
    SELECT a AS x FROM unnest(arr) AS a
    WHERE NOT (a = ANY(pg_temp.old_stored())) AND a NOT IN (SELECT k FROM hits)
    UNION
    SELECT k || '@city' FROM hits
  ) s;
$$ LANGUAGE sql;

-- The listed stored keys present in arr turned to city level.
CREATE OR REPLACE FUNCTION pg_temp.to_city(arr TEXT[], keys TEXT[]) RETURNS TEXT[] AS $$
  SELECT COALESCE(array_agg(DISTINCT CASE WHEN a = ANY(keys) THEN a || '@city' ELSE a END ORDER BY CASE WHEN a = ANY(keys) THEN a || '@city' ELSE a END), ARRAY[]::TEXT[])
  FROM unnest(arr) AS a;
$$ LANGUAGE sql IMMUTABLE;

-- 1. Ranks: an old key on the rank or on its job widens what the rank and its job hold (written on the rank).
UPDATE "Rank" r
SET "permissions" = pg_temp.widen(r."permissions", r."permissions" || j."permissions", r."permissions" || j."permissions")
FROM "JobType" j
WHERE j."id" = r."jobId" AND (r."permissions" || j."permissions") && pg_temp.old_stored();

-- 2. Jobs: an old key on a job widens what the job itself holds (never a key only some of its ranks hold).
UPDATE "JobType" j
SET "permissions" = pg_temp.widen(j."permissions", j."permissions", j."permissions")
WHERE j."permissions" && pg_temp.old_stored();

-- 3. Personal additions: an old key added to one employee widens everything they hold (ranks, their jobs, additions),
--    less what was removed for them, as personal additions at city level.
UPDATE "User" u
SET "extraPermissions" = pg_temp.widen(u."extraPermissions", u."extraPermissions", held.keys)
FROM (
  SELECT u2."id", COALESCE(array_agg(DISTINCT k) FILTER (WHERE k IS NOT NULL AND NOT (regexp_replace(k, '@city$', '') = ANY(u2."revokedPermissions"))), ARRAY[]::TEXT[]) AS keys
  FROM "User" u2
  LEFT JOIN LATERAL (
    SELECT unnest(r."permissions" || jt."permissions") AS k
    FROM "Rank" r JOIN "JobType" jt ON jt."id" = r."jobId"
    WHERE r."id" = u2."rankId" OR r."id" IN (SELECT ur."rankId" FROM "UserRank" ur WHERE ur."userId" = u2."id")
    UNION ALL SELECT unnest(u2."extraPermissions")
  ) ks ON true
  WHERE u2."extraPermissions" && pg_temp.old_stored()
  GROUP BY u2."id"
) held
WHERE held."id" = u."id";

-- 4. «نطاق المدن» other than their own city: their bookings / trips / manifests keys at city level, in every program.
UPDATE "User" u
SET "extraPermissions" = (
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::TEXT[]) FROM (
    SELECT unnest(u."extraPermissions") AS x
    UNION
    SELECT ks.k || '@city' FROM (
      SELECT unnest(r."permissions" || jt."permissions") AS k
      FROM "Rank" r JOIN "JobType" jt ON jt."id" = r."jobId"
      WHERE r."id" = u."rankId" OR r."id" IN (SELECT ur."rankId" FROM "UserRank" ur WHERE ur."userId" = u."id")
      UNION ALL
      SELECT unnest(u."extraPermissions")
    ) ks
    WHERE ks.k ~ '^(cashier:|team:)?(bookings|trips|manifests)\.[a-z_]+$'
      AND NOT (ks.k = ANY(pg_temp.old_stored()))
      AND NOT (ks.k = ANY(u."revokedPermissions"))
  ) s
)
WHERE u."role" NOT IN ('PASSENGER', 'ADMIN') AND u."cityScope" <> 'OWN_CITY';

-- 5. The ready-made city ranks see every box, branch and trip of their city (20270208090000_city_and_branch_roles):
--    their bookings, manifests and branches keys at city level as well (their cash and finance keys were widened above).
UPDATE "Rank" SET "permissions" = pg_temp.to_city("permissions", ARRAY[
  'cashier:bookings.view', 'cashier:bookings.list', 'cashier:manifests.view', 'cashier:branches.view',
  'cashier:cash.view', 'cashier:collections.view', 'cashier:custody.settle', 'cashier:expenses.view', 'cashier:remittances.view',
  'cashier:city_box.view', 'cashier:intercity.view', 'cashier:city_closing.view'
]) WHERE "id" = 'rank-city-manager';

UPDATE "Rank" SET "permissions" = pg_temp.to_city("permissions", ARRAY[
  'cashier:branches.view', 'cashier:cash.view', 'cashier:expenses.view', 'cashier:remittances.view',
  'cashier:city_box.view', 'cashier:intercity.view'
]) WHERE "id" = 'rank-city-treasurer';

-- 6. Nothing holds an old key any more, whatever the path (a removal of one means nothing now either).
UPDATE "Rank" SET "permissions" = ARRAY(SELECT a FROM unnest("permissions") AS a WHERE NOT (a = ANY(pg_temp.old_stored())) ORDER BY a)
WHERE "permissions" && pg_temp.old_stored();
UPDATE "JobType" SET "permissions" = ARRAY(SELECT a FROM unnest("permissions") AS a WHERE NOT (a = ANY(pg_temp.old_stored())) ORDER BY a)
WHERE "permissions" && pg_temp.old_stored();
UPDATE "User" SET "extraPermissions" = ARRAY(SELECT a FROM unnest("extraPermissions") AS a WHERE NOT (a = ANY(pg_temp.old_stored())) ORDER BY a)
WHERE "extraPermissions" && pg_temp.old_stored();
UPDATE "User" SET "revokedPermissions" = ARRAY(SELECT a FROM unnest("revokedPermissions") AS a WHERE NOT (a = ANY(pg_temp.old_stored())) ORDER BY a)
WHERE "revokedPermissions" && pg_temp.old_stored();
