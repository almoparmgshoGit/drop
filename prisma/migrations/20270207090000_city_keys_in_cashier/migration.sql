-- The cities, their boxes, transfers and branch view are now used in the cashier program too.
-- Whoever holds one of these keys in the panel gets it in the cashier program as well ("cashier:" prefix),
-- so nobody loses or gains anything beyond the same permission in the second program. Safe to run again.

CREATE OR REPLACE FUNCTION pg_temp.with_cashier_city_keys(perms TEXT[]) RETURNS TEXT[] AS $$
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[]) FROM (
    SELECT unnest(perms) AS k
    UNION
    SELECT 'cashier:' || p FROM unnest(perms) AS p
    WHERE p = ANY (ARRAY[
      'cities.view', 'cities.manage', 'cities.all', 'city_box.view', 'city_box.operate', 'city_box.expenses',
      'cash.overview', 'cash.reverse', 'expenses.approve_city', 'expenses.approve_owner', 'expense_settings.manage',
      'intercity.view', 'city_closing.view', 'city_closing.approve',
      'branches.view', 'remittances.view', 'remittances.create', 'remittances.match'
    ])
  ) s;
$$ LANGUAGE sql IMMUTABLE;

UPDATE "JobType" SET "permissions" = pg_temp.with_cashier_city_keys("permissions") WHERE cardinality("permissions") > 0;
UPDATE "Rank" SET "permissions" = pg_temp.with_cashier_city_keys("permissions") WHERE cardinality("permissions") > 0;
UPDATE "User" SET "extraPermissions" = pg_temp.with_cashier_city_keys("extraPermissions") WHERE cardinality("extraPermissions") > 0;
UPDATE "User" SET "revokedPermissions" = pg_temp.with_cashier_city_keys("revokedPermissions") WHERE cardinality("revokedPermissions") > 0;
