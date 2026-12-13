# Permission scope: «فرعه / مدينته» per permission (user decisions 2026-12-13)

## Rule
Every permission an employee holds works on **their own branch only** by default. Each permission (on a rank or on one
employee) can be widened to **«مدينته»** = every branch of the employee's city(ies) (`req.user.cityIds` / `cityBranchIds`,
from the branch's city + CityStaff). Nobody sees all cities except ADMIN and holders of `cities.all`. Enforced on the
server for every endpoint (never only in the UI). Shared reference data (hotels catalogue, packages, cities list, buses,
expense items) stays visible.

## Decisions
1. **Trips**: an employee sees the trips owned by their city (`Trip.ownerCityId ∈ cityIds`) — needed to sell. Bookings,
   manifests and money INSIDE a trip show their branch's rows only, unless that permission is «مدينته».
2. **Customers** (no branch field): the list shows customers who booked at their branch (or city when the permission is
   «مدينته») via `Booking.branchId` / `sellingCityId`; a customer's detail shows only in-scope bookings/wallet movements.
   An exact full phone search stays available to book a new/returning customer, returning the customer's basic record
   only, never their other-branch bookings.
3. **The old wideners are replaced**: `bookings.all_branches`, `cash.all_branches`, `finance.all_branches`,
   `vouchers.all_branches`, `hr.all_branches`, `branches.all` (as a data widener), `owner.confirm` acting as all-branches,
   and the per-employee `User.cityScope` / `scopeCities` (matching trips by city NAME with `contains`). A migration turns
   each holder's related permissions into «مدينته» and removes the old keys from ranks/jobs/users. Name-based city matching
   (`branch-city.util.ts` `cityTripWhere` / `cityBookingsWhere` / `servedCity`) is no longer used for access; use
   `Trip.ownerCityId` and `Branch.cityId`.
4. **Data with no branch** (chats, complaints, marketers, campaigns, incidents/trip reports, supplier balances, crew
   requests and penalties): shown only where it relates to their branch/city — through the customer's bookings, the
   trip's owner city, or the staff member's branch. Ordinary keys must never widen scope on their own (today
   `collections.collect` + `allBranches=1`/`q`, `marketers.commissions`, `remittances.match`, `city_box.*`,
   `cash.overview`, `customers.list` do).

## Storage
A permission held at city level is stored with the suffix `@city` on the stored key, e.g. `cashier:bookings.view@city`,
`collections.collect@city`, in `Rank.permissions`, `JobType.permissions`, `User.extraPermissions`. `revokedPermissions`
revoke a key whatever its scope. `permissionsOf` returns plain keys (so every existing `@RequirePermissions` keeps
working) and a second list `cityPermissions` (plain keys held at city level, for the current program). Union across
multiple ranks: city wins over branch.

## Server helper (common/utils/permission-scope.util.ts)
`scopeFor(user, key | key[])` → `{ kind: 'ALL' } | { kind: 'CITY', branchIds, cityIds } | { kind: 'BRANCH', branchId, cityIds }`
(ALL = ADMIN or cities.all; CITY when any of the keys is held @city; else BRANCH; a staff member with no branch and no
city → BRANCH with branchId null = nothing). Plus Prisma helpers: `bookingWhere(scope)` (branchId in…; app/web bookings
with no branch → by `sellingCityId` / trip owner city only at CITY/ALL), `branchIdWhere(scope)`, `tripWhere(user)`
(ownerCityId ∈ cityIds), `customerWhere(scope)` (bookings.some in scope). `branchLimitOf` and friends become thin
wrappers over it so existing consumers keep compiling.

## UI
Panel rank screen and employee access dialog (components/ProgramPermissions.tsx): each ticked permission shows a small
toggle «فرعه / مدينته» (default فرعه). Employee screen: personal additions can carry @city; a rank permission can be
widened for one employee by adding the @city variant as a personal addition. Cashier app has no permission screens.
