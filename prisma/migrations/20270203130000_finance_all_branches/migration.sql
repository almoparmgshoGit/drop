-- «التقارير والحسابات المالية لكل الفروع»: reports, closings, settlement, expenses, payments, companies and letters are now
-- held to the employee's own branch unless they hold it. Given to whoever already reached every branch's money, and to
-- head-office employees (no branch), so nobody who worked company-wide loses a page.
UPDATE "Rank" SET "permissions" = array_append("permissions", 'finance.all_branches')
WHERE NOT ('finance.all_branches' = ANY("permissions"))
  AND ('cash.all_branches' = ANY("permissions") OR 'owner.confirm' = ANY("permissions"));

UPDATE "JobType" SET "permissions" = array_append("permissions", 'finance.all_branches')
WHERE NOT ('finance.all_branches' = ANY("permissions"))
  AND ('cash.all_branches' = ANY("permissions") OR 'owner.confirm' = ANY("permissions"));

UPDATE "User" SET "extraPermissions" = array_append("extraPermissions", 'finance.all_branches')
WHERE "role" IN ('STAFF', 'DRIVER')
  AND NOT ('finance.all_branches' = ANY("extraPermissions"))
  AND ("branchId" IS NULL OR 'cash.all_branches' = ANY("extraPermissions") OR 'owner.confirm' = ANY("extraPermissions"));
