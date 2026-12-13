-- Each program has its own permissions: the panel, the cashier program and the team app. A key is stored as it is for
-- the panel and with the program's prefix for the others ("cashier:bookings.create", "team:crew.board").
-- Until now one set served all three. Each program now gets, of what a job, a rank or an employee holds today, only the
-- permissions that program really has (its own screens and the actions on them, as listed in common/permissions.ts):
-- the cashier program is not given payroll, closings or the website, and the team app only its crew and operations work.
-- So nobody loses anything they used in any program, and nothing is given in a program that does not have it.

CREATE OR REPLACE FUNCTION pg_temp.for_programs(keys TEXT[]) RETURNS TEXT[] AS $$
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[]) FROM (
    SELECT unnest(keys) AS k
    UNION SELECT 'cashier:' || p FROM unnest(keys) AS p WHERE p = ANY(ARRAY[
    'dashboard.view', 'trips.view', 'trips.manage', 'trips.delete', 'trips.start', 'trips.crew',
    'bookings.view', 'bookings.list', 'bookings.all_branches', 'bookings.create',
    'bookings.price_override', 'bookings.edit', 'bookings.rebook', 'bookings.unboard', 'bookings.cancel',
    'data.print', 'cancellations.review', 'cancellations.approve', 'manifests.view',
    'manifests.inventory', 'reports.view', 'reports.manage', 'complaints.view', 'complaints.manage',
    'complaints.assign', 'hotels.view', 'hotels.book', 'hotels.rates', 'hotels.manage', 'buses.view',
    'buses.manage', 'buses.rates', 'buses.accounts', 'buses.delete', 'packages.view', 'packages.delete',
    'cash.view', 'cash.operate', 'custody.issue', 'custody.settle', 'collections.view',
    'collections.collect', 'collections.assign', 'cash.all_branches', 'branches.all', 'branches.manage',
    'payments.view', 'refunds.execute', 'refunds.override_policy', 'bookings.compensate',
    'finance.all_branches', 'analytics.export', 'invoices.view', 'tax.view', 'trip_accounts.view',
    'trip_accounts.manage', 'expenses.view', 'expenses.manage', 'vouchers.view', 'vouchers.create',
    'vouchers.approve', 'vouchers.post', 'vouchers.void', 'vouchers.all_branches', 'vouchers.design',
    'companies.view', 'companies.manage', 'suppliers.manage', 'supplier_requests.view',
    'supplier_requests.manage', 'supplier_requests.design', 'owner.confirm', 'customers.view',
    'customers.list', 'customers.manage', 'wallet.adjust', 'wallet.adjust_unlimited',
    'wallet.adjust_self', 'customers.block', 'marketers.view', 'marketers.manage', 'marketers.request',
    'marketers.book_direct', 'marketers.print', 'marketers.collect', 'marketers.custody', 'chat.view',
    'chat.reply', 'loyalty.view', 'loyalty.manage', 'loyalty.delete', 'loyalty.adjust',
    'loyalty.adjust_unlimited', 'loyalty.adjust_self', 'coupons.manage', 'employees.view',
    'employees.manage', 'employees.discipline', 'settings.manage', 'integrations.manage',
    'notifications.manage', 'notifications.send', 'notifications.log', 'notifications.campaigns',
    'notifications.delete', 'notifications.campaigns_unlimited', 'notifications.stations', 'radio.use',
    'radio.manage', 'alerts.send'
  ]::TEXT[])
    UNION SELECT 'team:' || p FROM unnest(keys) AS p WHERE p = ANY(ARRAY[
    'trips.view', 'trips.manage', 'trips.start', 'trips.crew', 'reports.view', 'reports.manage',
    'marketers.view', 'employees.discipline', 'crew.trips', 'crew.manifest', 'crew.board', 'crew.track',
    'crew.status', 'crew.notify', 'crew.custody', 'crew.housing', 'radio.use', 'radio.manage',
    'alerts.send'
  ]::TEXT[])
  ) s;
$$ LANGUAGE sql IMMUTABLE;

UPDATE "JobType" SET "permissions" = pg_temp.for_programs("permissions") WHERE cardinality("permissions") > 0;
UPDATE "Rank" SET "permissions" = pg_temp.for_programs("permissions") WHERE cardinality("permissions") > 0;
UPDATE "User" SET "extraPermissions" = pg_temp.for_programs("extraPermissions") WHERE cardinality("extraPermissions") > 0;
UPDATE "User" SET "revokedPermissions" = pg_temp.for_programs("revokedPermissions") WHERE cardinality("revokedPermissions") > 0;

-- A ready-made cashier job: what a counter employee needs in the cashier program, and nothing in the panel or the team app.
-- Management edits it like any other job, down to each permission.
INSERT INTO "JobType" ("id", "name", "description", "tripRole", "permissions", "isSystem")
VALUES (
  'job-cashier',
  'كاشير',
  'موظف الحجوزات في برنامج الكاشير: صلاحيات جاهزة تعدّلها الإدارة',
  'NONE',
  ARRAY[
    'cashier:trips.view',
    'cashier:bookings.view', 'cashier:bookings.list', 'cashier:bookings.create', 'cashier:bookings.edit',
    'cashier:manifests.view',
    'cashier:cash.view', 'cashier:cash.operate',
    'cashier:collections.view', 'cashier:collections.collect',
    'cashier:customers.view',
    'cashier:invoices.view',
    'cashier:hotels.view', 'cashier:packages.view',
    'cashier:marketers.view', 'cashier:marketers.custody'
  ],
  false
)
ON CONFLICT DO NOTHING;

INSERT INTO "Rank" ("id", "name", "description", "role", "jobId", "permissions")
SELECT 'rank-cashier', 'كاشير', 'رتبة موظفي برنامج الكاشير', 'STAFF', j."id", ARRAY[]::TEXT[]
FROM "JobType" j WHERE j."id" = 'job-cashier'
ON CONFLICT DO NOTHING;

-- Permissions are set on the rank, program by program; the jobs screen keeps a job's name and trip role only.
-- So each job's permissions move to every rank of it, and the job keeps none: nobody gains or loses anything.
-- The supervisor's and the driver's jobs keep theirs: they are what any employee marked as a supervisor or a driver
-- takes, whatever their rank, and are edited on those two jobs.
UPDATE "Rank" r SET "permissions" = (
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[]) FROM unnest(r."permissions" || j."permissions") AS k
)
FROM "JobType" j
WHERE r."jobId" = j."id" AND NOT j."isSystem" AND j."id" NOT IN ('job-supervisor', 'job-driver') AND cardinality(j."permissions") > 0;

UPDATE "JobType" SET "permissions" = ARRAY[]::TEXT[]
WHERE NOT "isSystem" AND "id" NOT IN ('job-supervisor', 'job-driver') AND cardinality("permissions") > 0;
