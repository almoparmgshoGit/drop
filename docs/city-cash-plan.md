# City cash boxes «صندوق المدينة»: implementation plan

## 0. How the current code works (what the plan builds on)

- **A branch box is a chain of daily sessions, not one persistent box.**
  - `CashSession` (schema ~L2362) is one row per day per branch: `kind MAIN|CASHIER`, `businessDate`, `openingBalance`, `countedCash`, and cashier boxes linked by `mainSessionId`.
  - The balance is always summed from `CashMovement` rows: `cash.service.ts` `balanceOf` L991–1035.
  - Triggers (migration `20261104150000_cash_and_custody` L189–226) make `CashMovement` append-only, refuse inserts into a CLOSED session, and freeze closed sessions.
  - Consequence: any backfill `UPDATE` on closed `CashSession` rows will fail. Never backfill `CashSession`.
- **Remittances today are drawer-based.**
  - `remittances.service.ts` `create` L218: it takes closed MAIN drawers not yet remitted (`unremittedSessions`, cash.service L1059, using `sessionNet` L1043) and links them through `RemittedSession`.
  - If today's drawer is open, the cash leaves through a `REMITTANCE_OUT` movement (L254–255). Otherwise the next opening subtracts it (`remittedWhileClosed` L1071, used in `openSession` L301).
  - Owner confirm/reject (WhatsApp OTP) is at L324–408; the bank `match` at L413; the `DIFFERENCE`/`REJECTED`/`justify` model at L437.
  - Guard trigger: migration `20261121090000…` L301–321.
- **Cashier→main handover** is `receiveHandover` (cash.service L559–628). A shortage becomes a `Custody` on the cashier (L596–611).
- **Branch access today:**
  - `cash.all_branches` (cash), `finance.all_branches` (reports, via `common/utils/branch-scope.util.ts` `branchLimitOf`/`scopedBranchId`/`assertBranchRecord`, 18 consumer files).
  - The global `BranchAccessGuard` (`common/guards/branch-access.guard.ts`) and the global `TripScopeGuard` (`common/guards/trip-scope.guard.ts`); all guards are registered in `app.module.ts` L144–148.
  - `cityScope`/`scopeCities` (`common/utils/branch-city.util.ts`) is an *operational* scope that matches trips by city name in origin/destination. It is not ownership. Keep it as is.
- **Permissions:** `permissionsOf` (permissions.ts L359–377) takes one `rank` (plus `job`), `extraPermissions` and `revokedPermissions`. `RANK_PERMISSIONS_SELECT` is at L345.
- **Other facts the plan relies on:**
  - `Branch` (~L2299) has `city String?`, `code String? @unique` and a single `managerId`. `managesBranch` (cash.service L1204) decides who runs the main box.
  - `GeneralExpense` (~L3995) has `category` (enum), `branchId?`, `tripId?`, and void-by-reversal through `EXPENSE_PAYMENT`/`EXPENSE_REVERSAL` movements (general-expenses.service L128–231).
  - `Booking` (~L1353) already has `branchId`. `Trip` (L615) has no owner city.
  - A bus with `officeId` null is the company's own bus.

## 1. Data model

### 1.1 Design choice: a new persistent city ledger (do not extend `CashSession`)

**Decision: city boxes get their own append-only ledger, `CityBoxEntry`. `CashSession` is not extended.**

Why not extend `CashSession`:
- `CashSession.branchId` is required and assumed everywhere (`lockBranch`, `visibleBranch`, every report).
- Its business-day open/close cycle and the closed-session triggers would force a city treasurer to "open the city box daily". The spec has no such step.
- Adding a CITY kind would touch every `kind: 'MAIN'` query, which breaks the rule "do not change current /cash logic".

How the city ledger works:
- The balance is `SUM(delta)` over the city's entries. Nothing is stored, the same principle as `balanceOf`.
- Concurrency uses the existing lock pattern: `SELECT … FROM "City" WHERE id=$1 FOR UPDATE`.
- A "closing" of the city box is a periodic count (`CityBoxCount`). It is not a session.

There is also a **registry** model, `CashBox`, with one row per box at every level. It holds what the spec puts on a box: name, level, parent, city, branch, responsible person, cash cap, spend limit, status. It feeds the `/cash/overview` tree and the cap and limit checks. Branch and cashier money still lives in `CashSession`/`CashMovement`. `CashBox` rows for those levels are metadata only.

### 1.2 Design choice: generalize `CashRemittance` as the transfer register

**Decision: no separate `cash_transfers` table. `CashRemittance` becomes the transfer register.** The Prisma model name stays `CashRemittance` so the ~200 existing references keep compiling. The UI calls it «التحويلات».

Why:
- The branch→city remittance is exactly today's drawer-based remittance (`RemittedSession`, `REMITTANCE_OUT`, `remittedWhileClosed`, cancel→`REMITTANCE_RETURN`). Re-implementing that on a new table would duplicate the riskiest code.
- The city→owner leg reuses the OTP/bank confirm, reject, match and justify flows unchanged.
- The status enum already maps to the spec: `PENDING` = مُرسَل, `RECEIVED` = مُستلَم, `DIFFERENCE` = مُستلَم بفرق.
- Every consumer (section 4) keeps working and only needs `kind` filters.

### 1.3 Prisma additions and changes (all in WP1)

```prisma
enum CityKind { OWNED FRANCHISE }
enum CityStatus { ACTIVE SUSPENDED }
enum CommissionMode { PERCENT PER_SEAT }
enum CityStaffRole { MANAGER TREASURER }
enum CashBoxLevel { CITY BRANCH CASHIER }
enum CashBoxStatus { ACTIVE SUSPENDED }
enum CashTransferKind { BRANCH_TO_OWNER BRANCH_TO_CITY BRANCH_TO_BANK CITY_TO_OWNER CITY_TO_BANK CITY_TO_BRANCH }
enum CityBoxEntryType { TRANSFER_IN TRANSFER_OUT TRANSFER_RETURN EXPENSE_PAYMENT EXPENSE_REVERSAL COUNT_SHORTAGE COUNT_SURPLUS ADJUSTMENT_IN ADJUSTMENT_OUT }
enum ExpenseStatus { PENDING_APPROVAL APPROVED REJECTED }
enum ExpenseApprover { CITY_MANAGER OWNER }
enum IntercityDueStatus { OPEN SETTLED }
// CashMovementType: ADD VALUE 'CITY_FUNDING_IN', 'CITY_TRANSFER_OUT'
// GeneralExpenseCategory: ADD VALUE 'FUEL', 'BUS_MAINTENANCE', 'SALARIES' (optional; else map via item)

model City {
  id String @id @default(uuid())
  name String @unique            // ينبع
  code String @unique            // YNB
  kind CityKind @default(OWNED)
  status CityStatus @default(ACTIVE)
  notes String?
  intercityCommissionMode  CommissionMode @default(PERCENT)   // what this city's branches keep selling other cities' trips
  intercityCommissionValue Decimal @default(0) @db.Decimal(12, 2)
  salesPercent      Decimal @default(0)     @db.Decimal(5, 2)   // franchise
  marketingMonthly  Decimal @default(500)   @db.Decimal(12, 2)
  setupFeeTotal     Decimal @default(15000) @db.Decimal(12, 2)
  setupInstalment   Decimal @default(0)     @db.Decimal(12, 2)
  setupStartMonth   String?                                    // YYYY-MM
  officeRentMonthly Decimal @default(0)     @db.Decimal(12, 2)   // agent office rent owed to owner
  transferSeq Int @default(0)                                  // last serial number given out in this city
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  branches Branch[]; staff CityStaff[]; boxes CashBox[]; entries CityBoxEntry[]; counts CityBoxCount[]
  ownedTrips Trip[] @relation("TripOwnerCity"); closings CityClosing[]
  duesSold IntercityDue[] @relation("DueSeller"); duesOwned IntercityDue[] @relation("DueOwner")
}
model CityStaff {            // several managers/treasurers per city (user decision)
  cityId String; city City @relation(fields:[cityId], references:[id], onDelete: Cascade)
  userId String; user User @relation("CityStaff", fields:[userId], references:[id], onDelete: Cascade)
  role CityStaffRole @default(TREASURER)
  assignedByName String?; assignedAt DateTime @default(now())
  @@id([cityId, userId]); @@index([userId])
}
model UserRank {             // additional ranks; User.rankId stays the PRIMARY rank (role, HR trip allowance, display)
  userId String; user User @relation(fields:[userId], references:[id], onDelete: Cascade)
  rankId String; rank Rank @relation(fields:[rankId], references:[id], onDelete: Restrict)
  assignedByName String?; assignedAt DateTime @default(now())
  @@id([userId, rankId]); @@index([rankId])
}
model CashBox {
  id String @id @default(uuid())
  level CashBoxLevel
  name String                           // «صندوق ينبع» «صندوق الاربعين» «كاشير ١ — الاربعين»
  cityId String; city City @relation(fields:[cityId], references:[id], onDelete: Restrict)
  branchId String?; branch Branch? @relation(fields:[branchId], references:[id], onDelete: Restrict)
  holderId String?                      // CASHIER level: the cashier
  parentId String?; parent CashBox? @relation("BoxTree", fields:[parentId], references:[id], onDelete: Restrict); children CashBox[] @relation("BoxTree")
  responsibleId String?; responsible User? @relation("BoxResponsible", fields:[responsibleId], references:[id], onDelete: SetNull)
  cashCap    Decimal? @db.Decimal(12, 2)
  spendLimit Decimal? @db.Decimal(12, 2)   // one expense above it waits for approval
  dailyLimit Decimal? @db.Decimal(12, 2)   // cashier: trip expenses per day
  status CashBoxStatus @default(ACTIVE)
  createdAt DateTime @default(now()); updatedAt DateTime @updatedAt
  entries CityBoxEntry[]; counts CityBoxCount[]
  @@index([cityId, level]); @@index([branchId]); @@index([parentId])
}
// SQL partial uniques: one CITY box per city; one BRANCH box per branch; one CASHIER box per (branchId, holderId).
model CityBoxEntry {         // append-only (trigger); balance = SUM(delta)
  id String @id @default(uuid())
  number Int @unique @default(autoincrement())
  boxId String; box CashBox @relation(fields:[boxId], references:[id], onDelete: Restrict)
  cityId String; city City @relation(fields:[cityId], references:[id], onDelete: Restrict)
  type CityBoxEntryType
  amount Decimal @db.Decimal(12, 2)     // > 0
  delta  Decimal @db.Decimal(12, 2)     // +amount in / -amount out (CHECK)
  remittanceId String?; generalExpenseId String?; countId String?; reversesId String?
  reason String?
  createdById String; createdByName String?; createdAt DateTime @default(now())
  @@index([boxId, createdAt]); @@index([cityId, createdAt]); @@index([remittanceId]); @@index([generalExpenseId])
}
model CityBoxCount {         // city box "closing" = a count; append-only
  id String @id @default(uuid()); number Int @unique @default(autoincrement())
  boxId String; box CashBox @relation(...); cityId String; city City @relation(...)
  expected Decimal @db.Decimal(12,2); counted Decimal @db.Decimal(12,2); difference Decimal @db.Decimal(12,2)
  note String?; custodyId String? @unique
  countedById String; countedByName String?; createdAt DateTime @default(now())
  @@index([boxId, createdAt])
}
model ExpenseItem {          // owner-managed chart of items; deactivate, never delete
  id String @id @default(uuid())
  name String @unique
  category GeneralExpenseCategory @default(OTHER)   // drives the settlement line (rent/utilities/other…)
  levels CashBoxLevel[] @default([BRANCH, CITY])
  requiresTrip Boolean @default(false)
  isActive Boolean @default(true); sortOrder Int @default(0)
  createdByName String?; createdAt DateTime @default(now())
  expenses GeneralExpense[]
}
model IntercityDue {         // append-only except status/closingId set once
  id String @id @default(uuid()); number Int @unique @default(autoincrement())
  bookingId String; booking Booking @relation(fields:[bookingId], references:[id], onDelete: Restrict)
  sellingCityId String; sellingCity City @relation("DueSeller", ...)
  owningCityId  String; owningCity  City @relation("DueOwner", ...)
  sellingBranchId String?
  amount Decimal @db.Decimal(12,2)      // money the booking holds (a delta row on later change)
  seats Int @default(0)
  commission Decimal @db.Decimal(12,2)
  due Decimal @db.Decimal(12,2)         // amount - commission (signed on adjustments)
  month String                          // YYYY-MM it settles in
  status IntercityDueStatus @default(OPEN)
  closingId String?; reversesId String?; reason String?
  createdAt DateTime @default(now())
  @@index([sellingCityId, month]); @@index([owningCityId, month]); @@index([bookingId])
}
model CityClosing {
  id String @id @default(uuid()); number Int @unique @default(autoincrement())
  cityId String; city City @relation(...)
  month String
  figures Json                          // every line as printed
  sales Decimal @db.Decimal(14,2); expenses Decimal @db.Decimal(14,2); net Decimal @db.Decimal(14,2)
  dueToOwner Decimal @db.Decimal(14,2)
  note String?
  approvedById String; approvedByName String?; approvedAt DateTime @default(now())
  ownerApprovedById String?; ownerApprovedByName String?; ownerApprovedAt DateTime?   // owner approval LOCKS the month
  voidedAt DateTime?; voidedByName String?; voidReason String?
  adjustments CityClosingAdjustment[]
  @@index([cityId, month])              // SQL partial unique (cityId, month) WHERE voidedAt IS NULL
}
model CityClosingAdjustment { // owner-approved correction after lock
  id String @id @default(uuid()); closingId String; closing CityClosing @relation(...)
  line String; amount Decimal @db.Decimal(12,2); reason String
  approvedById String; approvedByName String?; createdAt DateTime @default(now())
}
```

Changes to existing models:

- **Branch:**
  - add `cityId String @default("city-yanbu")` and its relation to `City`, plus `boxes CashBox[]`, `@@index([cityId])`.
  - The default is transitional, so `createBranch(dto)` (cash.service L169) keeps compiling. The UI always sends `cityId`.
  - `code` stays optional but is needed for serial numbers.
  - The free-text `city` column stays, because the operational `cityScope` uses it.
- **Trip:** add `ownerCityId String @default("city-yanbu")` with relation `"TripOwnerCity"` and `@@index([ownerCityId, departureTime])`. There are 4 create sites in trips.service.ts (L711, 1206, 2108, 3291). WP5 sets the value explicitly.
- **Booking:** add `sellingCityId String?` (relation to City) and `cashierSessionId String?` (the cashier `CashSession` that took the cash), plus `@@index([sellingCityId])`. Create sites: bookings.service L1081, booking-additions.service L296, branch-bookings.service L1060.
- **CashRemittance:**
  - `branchId` becomes `String?`. It is the sending branch only, null when a city sends.
  - Add `kind CashTransferKind @default(BRANCH_TO_OWNER)`, `serial String? @unique`, `cityId String?`, `fromBoxId String?`, `toBoxId String?`, `toBranchId String?`, `receivedSessionId String?`, `shortageCustodyId String? @unique`, `reversesId String?` with self-relation `"TransferReversal"`, and `reason String?`.
  - Indexes: `@@index([cityId, createdAt])`, `@@index([kind, status])`, `@@index([toBranchId, status])`.
- **GeneralExpense:** add `itemId String?` (relation to ExpenseItem), `cityId String?`, `boxId String?` (relation to CashBox), `status ExpenseStatus @default(APPROVED)`, `approver ExpenseApprover?`, `spentById String?`, `spentByName String?`, `approvedById`, `approvedByName`, `approvedAt`, `rejectedByName`, `rejectedAt`, `rejectReason`. Indexes: `@@index([cityId, spentOn])`, `@@index([status])`.
- **User:** add `extraRanks UserRank[]`, `cityRoles CityStaff[] @relation("CityStaff")`, `responsibleBoxes CashBox[] @relation("BoxResponsible")`. Keep `rankId` as the primary rank.
- **Rank:** add `extraHolders UserRank[]`.

### 1.4 Balances
- **City box:** `SUM(delta)` of `CityBoxEntry` where `boxId` is the city box. Computed in `CityBoxService.balance(db, cityId)` under the City row lock for writes.
- **Branch box** (`CashBoxesService.branchBalance`):
  - if a MAIN session is open, `balanceOf(main).expected`;
  - otherwise the last closed MAIN `countedCash` minus `remittedWhileClosed`. That function becomes public, and today it is exactly what `openSession` expects as `carried`.
  - The cashier boxes are shown under it with `spendableOf`.
- **Cashier box:** `spendableOf(open cashier session)`.
- **Over cap:** `balance > cashCap`. Shown as a banner on `/cash`, `/cash/city` and `/cash/overview`. An optional `BOX_OVER_CAP` notification fires when a write crosses the cap.

### 1.5 How each transfer moves money
1. **Branch → city** (`BRANCH_TO_CITY`, method `CASH_HANDOVER`):
   - The same drawer selection as today (closed, unremitted MAIN drawers, `RemittedSession`).
   - **On send**, the branch side is exactly today's: `REMITTANCE_OUT` on today's open drawer, or deducted at the next opening through `remittedWhileClosed`. The branch drops immediately.
   - The city gets nothing until receipt.
   - **On receive** (`POST /cash-transfers/:id/receive`, by a city treasurer), the counted `receivedAmount` is checked:
     - A `CityBoxEntry TRANSFER_IN` of `receivedAmount` is written. Status becomes `RECEIVED`, or `DIFFERENCE` if the amounts differ (`difference = received - amount`).
     - A shortage creates a `Custody`, the same as `receiveHandover` L596–611:
       - The custody is charged to the sending branch box's responsible person (`CashBox.responsibleId`, falling back to `Branch.managerId`, then to `createdById`).
       - `branchId` is the sending branch and `issuedSessionId` is the last remitted session. Purpose: `عجز تحويل YNB-ARB-TR-000123`.
     - `confirmedVia='CITY_BOX'`.
   - **Cancel before receipt** is today's cancel (`REMITTANCE_RETURN`).
2. **Branch → bank** (`BRANCH_TO_BANK`): today's bank deposit plus `kind`, `serial` and `cityId`. The accountant matches it as today.
3. **City → branch funding** (`CITY_TO_BRANCH`):
   - **On send:** `CityBoxEntry TRANSFER_OUT` (spendable check), `toBranchId`, `PENDING`.
   - **On receive** by the branch treasurer (`managesBranch`): today's MAIN drawer must be open (the closed-session trigger forbids anything else). A new `CashMovement CITY_FUNDING_IN` of the received amount, with `remittanceId`, is written, and `receivedSessionId` is set.
   - A shortage creates a custody on the sending city's responsible person: `Custody.branchId` = receiving branch, recipient = the sender. Open question Q6.
   - **Cancel before receipt:** `CityBoxEntry TRANSFER_RETURN`.
4. **City → owner / bank** (`CITY_TO_OWNER` with `CASH_HANDOVER`, `CITY_TO_BANK` with `BANK_DEPOSIT` and the slip required):
   - `CityBoxEntry TRANSFER_OUT` on send.
   - Confirmation by the existing `/remittances/:id/code|confirm|reject` (`owner.confirm`) or `match` (`remittances.match`). The difference and justify logic is unchanged.
   - Cancel puts back `TRANSFER_RETURN`.
5. **Ad hoc branch → city out of today's drawer:** a new `CashMovement CITY_TRANSFER_OUT`. Used for reversals of a received funding and for the optional "remit part of today".
6. **`balanceOf` change** (cash.service L991): add `cityFunding = sum('CITY_FUNDING_IN')` and `cityTransfers = sum('CITY_TRANSFER_OUT')`, so `expected += cityFunding - cityTransfers`, and add both to `linesOf` (L87). For existing data both are 0, so `/cash` behaves exactly as before. `sessionNet` (L1043) needs no change, because counted already includes them.

### 1.6 Serial numbers
- Generated inside the transaction while holding the City lock:
  - `UPDATE "City" SET "transferSeq" = "transferSeq" + 1 WHERE id=$1 RETURNING "transferSeq", code`
  - then `serial = ${city.code}-${branch.code ?? 'CTY'}-TR-${seq.padStart(6,'0')}`, for example `YNB-ARB-TR-000123`.
- The serial is written in the INSERT and is immutable (guard trigger).
- A branch with no code falls back to `B${branchNo}`. Q3 asks for real codes.
- Legacy rows show `remittanceCode(number)`, i.e. `TR-0001` (remittances.service L21).
- Helper: `cash/transfer-serial.util.ts`.

### 1.7 No deletes; reversing vouchers
- **Transfers:** `POST /cash-transfers/:id/reverse {amount, reason}` (permission `cash.reverse`, the original must be `RECEIVED` or `DIFFERENCE`).
  - It creates the opposite-direction transfer with `reversesId` and `reason`, which then goes through send→receive normally (e.g. BRANCH_TO_CITY ↔ CITY_TO_BRANCH; CITY_TO_OWNER's reversal is an owner→city `ADJUSTMENT_IN` entry with owner approval).
  - The original stays and is shown as «معكوس».
- **City ledger corrections:** `ADJUSTMENT_IN`/`ADJUSTMENT_OUT` with `reversesId` and `reason`.
- **Expenses:** the existing void creates a reversal (EXPENSE_REVERSAL movement or CityBoxEntry), relabelled «عكس بقيد».
- **Triggers:** append-only on `CityBoxEntry`, `CityBoxCount`, `CityClosingAdjustment`. `IntercityDue` may only set status and `closingId` once. Extend the `CashRemittance` guard to freeze `kind`, `serial`, `cityId` (once set), `fromBoxId`, `toBoxId`, `toBranchId` and `reversesId`.
- **UI:** no delete button on any financial row. The existing pending-only cancel stays, since nothing has been received at that point.

### 1.8 Multiple ranks per employee
- `UserRank` join table; `User.rankId` stays the primary rank (role derivation in users.service L692/L900, HR `rank.tripAllowance`, display).
- New pieces in `permissions.ts`:
  - `RANK_FIELDS = { permissions, canSupervise, canDrive, job: { select: { permissions } } }`
  - `PERMISSION_USER_SELECT = { role, extraPermissions, revokedPermissions, canSupervise, canDrive, rank: { select: RANK_FIELDS }, extraRanks: { select: { rank: { select: RANK_FIELDS } } } }`
  - `holdsPermissionWhere(perms): Prisma.UserWhereInput`, which ORs over `rank.permissions`, `rank.job.permissions`, `extraRanks.some.rank.(permissions|job.permissions)` and `extraPermissions`, plus `role: ADMIN`.
  - `permissionsOf(user)` gains `extraRanks?: { rank: … }[]`: the union of all ranks' and jobs' permissions, with supervise/drive true if any rank sets it, then extra and revoked. Keep `RANK_PERMISSIONS_SELECT` as an alias.
- **Every file that selects a rank for permissions** (swap to `PERMISSION_USER_SELECT` / `holdsPermissionWhere`):
  - `auth/jwt.strategy.ts` L33
  - `auth/auth.service.ts` L60 (the `BranchAccount` type), L95 (`AUTH_USER_SELECT`), L352, L363, L408, L623
  - `common/services/notifications.service.ts` L258/L261
  - `cash/cash.service.ts` L84 (`HOLDER_FIELDS`)
  - `cash/collections.service.ts` L619
  - `closings/cash-activity.service.ts` L99
  - `chat/chat.module.ts` L525/L528
  - `complaints/complaints.service.ts` L492/L495
  - `marketers/marketers.service.ts` L464
  - `messaging/campaigns.service.ts` L373
  - `radio/radio.service.ts` L435
  - `notifications/notifications.module.ts` L161
  - `branches/branches.service.ts` L27/L35/L253/L260
  - `buses/drivers.service.ts` L50/L92/L117
  - `users/users.service.ts` L523–525 (crew filters), L668, L675–709, L769–779, L1027
  - `ranks/ranks.module.ts` L185/L204/L213/L243–245
  - `common/utils/crew-eligibility.util.ts` L9/L14 (add `extraRanks.some.rank.canSupervise|canDrive` and the job `tripRole`)
  - `common/audit-snapshots.ts` L189 (rank names, display only)
- Assigning ranks: `users.service.updateAccess` accepts `rankIds: string[]`, where the first is primary. Every rank must pass `assignableRank` and `assertWithinOwnAccess`, checked against the combined permission set.

### 1.9 City membership and isolation
- **User → cities:** `{branch.cityId}` ∪ `CityStaff.cityId`. A user is *unrestricted* if `role=ADMIN` or they hold `cities.all`.
- `common/utils/city-scope.util.ts` (new):
  - `loadCityAccess(db, userId, perms)` returns `{ all: true } | { all: false, cityIds, branchIds }`.
  - `cityWhereForBranch(limit)`, `assertCity(limit, cityId)`, `assertBranchInCity(limit, branchId)`.
- `jwt.strategy` puts `cityIds: string[] | null` and `cityBranchIds: string[] | null` on `req.user`. Two extra small queries per request; optionally cache in Redis for 60 seconds, keyed by user and invalidated when city staff or a branch's city changes.
- **`branchLimitOf`** (branch-scope.util.ts) gets a new return type: `{ all: true } | { all: false; branchId: string | null; branchIds: string[]; cityIds: string[] }`.
  - An "all branches" permission plus a city restriction gives `{all:false, branchIds: city branches}`.
  - Old callers that read only `branchId` fail closed (own branch) until each is updated to `branchIds`.
  - Add `branchFilter(limit)` = `{ branchId: { in } }` and extend `scopedBranchId` to accept `cityId`.
- **`BranchAccessGuard`:** for users who work across branches but have non-null `cityBranchIds`, any requested `branchId` must be in that list. A `cityId` in params/query/body, or the new header `x-city-id`, must be in `cityIds`.
- **`TripScopeGuard`:**
  - In addition to the name-based scope, if `trip.ownerCityId ∉ cityIds` → 403.
  - Exempt crew and routes decorated with the new `@SellsForeignTrips()` (in `common/decorators/auth.decorators.ts`). Those are sale routes such as seat maps and creating a booking on a trip, because a branch must be able to sell another city's multi-city trip.
- **Notifications:** `notifications.toStaff(..., { cityId })` limits the audience to that city's staff plus users with `cities.all`.

## 2. Migration SQL notes

Create one migration, `backend/prisma/migrations/<timestamp later than the newest at write time; currently 20270204090000_trip_web_image>_city_cash_boxes/migration.sql`. Re-check the folder right before creating it, because other sessions add migrations. Steps in order:

1. `CREATE TYPE` for all new enums. Add the new `CashMovementType` values (`ALTER TYPE "CashMovementType" ADD VALUE 'CITY_FUNDING_IN'; … 'CITY_TRANSFER_OUT';`), the same convention as `20270126090000_crew_money`. They are not used in the same migration.
2. `CREATE TABLE "City"`, then `INSERT INTO "City"(id,name,code,kind,"updatedAt") VALUES ('city-yanbu','ينبع','YNB','OWNED',now()) ON CONFLICT DO NOTHING;`.
3. `ALTER TABLE "Branch" ADD COLUMN "cityId" TEXT NOT NULL DEFAULT 'city-yanbu'` with an FK. Per the spec, **all** existing branches go under Yanbu. The free-text `Branch.city` is not modified.
   - Emit `RAISE NOTICE` for branches whose `city` text is non-null and not ينبع, so the admin can review them.
   - Optionally fill missing branch codes: `UPDATE "Branch" SET code='ARB' WHERE name IN ('الاربعين','الأربعين') AND code IS NULL AND NOT EXISTS(SELECT 1 FROM "Branch" WHERE code='ARB')`, and likewise HDQ/BHR/TST. Needs confirmation (Q3).
4. `Trip.ownerCityId` NOT NULL DEFAULT `'city-yanbu'` with FK and index. All old trips belong to Yanbu.
5. `Booking`: add `sellingCityId`, `cashierSessionId`, then backfill: `UPDATE "Booking" b SET "sellingCityId"=br."cityId" FROM "Branch" br WHERE b."branchId"=br.id;`. Booking has no trigger. `cashierSessionId` backfill is optional:

   ```sql
   UPDATE "Booking" b SET "cashierSessionId"=m."sessionId"
   FROM (SELECT DISTINCT ON ("bookingId") "bookingId","sessionId" FROM "CashMovement"
         WHERE type='BOOKING_RECEIPT' ORDER BY "bookingId","createdAt") m
   WHERE m."bookingId"=b.id;
   ```

6. `CashRemittance`:
   - `ALTER COLUMN "branchId" DROP NOT NULL`, then add the new columns. `kind` uses `DEFAULT 'BRANCH_TO_OWNER'`; adding a column with a default fires no trigger.
   - Backfill: `UPDATE "CashRemittance" r SET "cityId"=b."cityId" FROM "Branch" b WHERE r."branchId"=b.id;`. Allowed, because `cityId` is not in the guard list yet.
   - Then `CREATE OR REPLACE FUNCTION "guard_cash_remittance"()` adding `kind`, `serial`, `fromBoxId`, `toBoxId`, `toBranchId`, `reversesId`, and `cityId` (only when `OLD."cityId" IS NOT NULL`) to the frozen list.
7. `UserRank`, `CityStaff`, `CashBox`. Insert one CITY box (`'صندوق ينبع'`) and, per branch, a BRANCH box (`'صندوق ' || name`, parent = the city box, `responsibleId = managerId`). Cashier boxes are created lazily by `openCashierBox`. Partial unique indexes:
   - `CREATE UNIQUE INDEX "CashBox_one_city" ON "CashBox"("cityId") WHERE level='CITY';`
   - `… "CashBox_one_branch" ON "CashBox"("branchId") WHERE level='BRANCH';`
   - `… "CashBox_one_cashier" ON "CashBox"("branchId","holderId") WHERE level='CASHIER';`
8. `CityBoxEntry`, with `CHECK ("amount" > 0 AND ("delta" = "amount" OR "delta" = -"amount"))`, an append-only trigger copied from `reject_cash_movement_change`, and a second guard: entries only on a `level='CITY'` box. `CityBoxCount` is append-only.
9. `ExpenseItem` plus seed rows: وقود, صيانة الباصات, إيجار مكتب (OFFICE_RENT), كهرباء وماء (UTILITIES), رواتب, ضيافة (HOSPITALITY), تسويق (MARKETING), نثريات (OTHER). Set `levels` and `requiresTrip` per item; وقود and صيانة الباصات include CASHIER.
   - Then add the new `GeneralExpense` columns (`status DEFAULT 'APPROVED'`). Backfill `cityId` from the branch; leave `itemId` null for old rows.
10. `IntercityDue` (guard: only `status` OPEN→SETTLED and `closingId` null→value may change; no delete). `CityClosing` (partial unique `(cityId, month) WHERE "voidedAt" IS NULL`). `CityClosingAdjustment` (append-only).
11. Permission grants, the same pattern as `20270203130000_finance_all_branches`:
    - `cities.all`, `cash.overview` and `expense_settings.manage` go to every Rank, JobType and User extraPermissions that hold `owner.confirm`, `finance.all_branches` or `cash.all_branches`, plus head-office staff (no branch). Nobody who works company-wide today loses access.
    - `city_box.view`, `city_box.operate`, `city_box.expenses`, `expenses.approve_city`, `expenses.approve_owner`, `city_closing.view`, `city_closing.approve`, `intercity.view`, `cities.view` and `cities.manage` go to holders of `owner.confirm`.
    - `remittances.view` holders also get `city_box.view`.
12. Setting row `cashBoxPolicy` with the defaults: `{"branchSpendLimit":null,"citySpendLimit":null,"cashierDailyLimit":null,"invoiceRequiredAbove":null,"aboveBranchApprover":"CITY_MANAGER","aboveCityApprover":"OWNER"}`.

Balances stay unchanged: no money row is written. The city box starts at 0, and branch drawers are untouched.

Also required: `backend/src/modules/system-reset/system-reset.module.ts` (L40–83, L202–206) must list the new tables in its delete order, otherwise reset fails on FKs. It already disables triggers at L426.

## 3. New permission keys (permissions.ts, WP1)

Add a new group `'المدن وصناديقها'` and map it to `'counter'` in `GROUP_APPS` (L312) so the cashier app shows it:
- `cities.view`: عرض المدن وفروعها وصناديقها ضمن نطاقه
- `cities.manage`: إدارة المدن: الإضافة والتعديل والإيقاف وتعيين مدراء وأمناء صناديقها وشروط الفرنشايز وعمولة البيع بين المدن
- `cities.all`: الوصول إلى كل المدن (المالك والإدارة العامة)؛ بدونها مدينته فقط حتى مع صلاحيات «كل الفروع»
- `city_box.view`: عرض صندوق المدينة ورصيده وحركاته وتحويلاته
- `city_box.operate`: تشغيل صندوق المدينة: استلام توريدات الفروع وعدّها، تمويل الفروع، الجرد، والتوريد للمالك أو البنك
- `city_box.expenses`: تسجيل مصروفات صندوق المدينة (المصاريف المشتركة للمدينة)
- `cash.overview`: شجرة كل الصناديق وأرصدتها الحية والتحويلات المعلقة والصناديق المتجاوزة للسقف
- `cash.reverse`: تسجيل قيد عكسي على تحويل مستلَم مع ذكر السبب
- `expenses.approve_city`: اعتماد مصروفات الفروع التي تتجاوز حد الصرف أو رفضها (مدير المدينة)
- `expenses.approve_owner`: اعتماد مصروفات صناديق المدن التي تتجاوز الحد أو رفضها (المالك)
- `expense_settings.manage`: «إعدادات المصاريف والصناديق»: بنود المصاريف، حدود الصرف، سقوف الصناديق، ومن يعتمد فوق الحد
- `intercity.view`: عرض المستحقات بين المدن من بيع رحلات مدينة أخرى
- `city_closing.view`: عرض التصفية الشهرية للمدينة
- `city_closing.approve`: اعتماد التصفية الشهرية للمدينة (الإقفال النهائي واعتماد التسويات بصلاحية المالك)

Relabel these existing keys:
- `remittances.create` → «إنشاء توريد من صناديق فرعه المقفلة إلى صندوق المدينة أو إيداعه في البنك، وسحبه قبل استلامه»
- `remittances.view` → «عرض التحويلات والتوريدات (الفرع ↔ المدينة ↔ المالك والبنك)»
- `cash.all_branches` → mention «ضمن مدينته ما لم يملك كل المدن»

## 4. Moving remittances to the city level without breaking consumers

Rule: **`CashRemittance.branchId` is set only when a branch sends.** Every per-branch figure that today means "cash left the branch" therefore stays correct for `BRANCH_TO_OWNER`, `BRANCH_TO_CITY` and `BRANCH_TO_BANK`. Figures meaning "reached the owner" must filter `kind IN (BRANCH_TO_OWNER, CITY_TO_OWNER, BRANCH_TO_BANK, CITY_TO_BANK)`.

Consumers to update:
- `closings/remittances.service.ts` (WP3):
  - `shape` uses `row.branch?.name ?? city name`.
  - `visibleBranchIds` (L121) becomes city-aware.
  - `create` (L218): `CASH_HANDOVER` from a branch creates `BRANCH_TO_CITY` (serial, cityId, toBoxId; notify the city staff with `CITY_TRANSFER_SENT` instead of `REMITTANCE_SUBMITTED` to the owner). `BANK_DEPOSIT` creates `BRANCH_TO_BANK`.
  - `cancel` (L279) is kind-aware.
  - `confirm`/`reject`/`sendCode` accept only `BRANCH_TO_OWNER` (legacy pending) and `CITY_TO_OWNER`. `match` accepts only the bank kinds.
  - `summary` (L166): "unremitted" now means "waiting to remit to the city". Add `cityBoxes: [{cityId, balance, pendingToOwner}]`.
  - `periodFigures` (L464): `byBranch` unchanged; add `byCity` (CITY_TO_OWNER/BANK). Split pending into `pendingOwner` and `pendingCity`.
  - Extend the label maps (L22–30).
- `closings/settlement.service.ts` (WP5):
  - `cashFlow` L281–335: relabel the `remitted` row to «المورَّد من الفرع (للمدينة أو البنك)» and add a city→owner row.
  - L367–368 and L452–458: the pending and unexplained checks count owner-pending and city-pending separately.
  - `ownerHome` L705–739: list `CITY_TO_OWNER`/`CITY_TO_BANK` and legacy rows.
  - `figures` L158: add `status:'APPROVED'` on generalExpense.
- `closings/branch-statement.service.ts` (WP5): L19–30 labels (`REMITTANCE_OUT` → «توريد لصندوق المدينة أو البنك»; add `CITY_FUNDING_IN` +1 «تمويل من صندوق المدينة» and `CITY_TRANSFER_OUT` −1); L128 query keeps `branchId`; L242–246 "confirmed" includes RECEIVED/DIFFERENCE by the city.
- `closings/branch-statement-details.service.ts`: the `MOVEMENT_LABELS`/`MOVEMENT_SIGN` maps (L26/L46) are exhaustive `Record<CashMovementType,…>`, so WP1 must add the two new types to compile. L244, L306 and L645 show `serial ?? remittanceCode`.
- `closings/closings.service.ts` (WP5): L645–739 movement-type sums add `CITY_FUNDING_IN` (cash in) and `CITY_TRANSFER_OUT` (remitted); generalExpense reads (2 sites) add `status:'APPROVED'`.
- `closings/settlement.controller.ts`: the `/remittances` routes stay as they are. New transfer routes live in the new `cash/cash-transfers.controller.ts`.
- `cash/cash.service.ts` (WP3): `remittedWhileClosed` (L1071) counts only branch-origin kinds (`branchId` set), which already holds. Make it public as `branchSafeBalance`.
- `bulk/bulk.service.ts` L499/L511 (a branch's `_count.remittances` still counts branch-origin rows): no change. `system-reset.module.ts`: covered in section 2.
- Panel `app/(admin)/remittances/page.tsx`, `app/(admin)/owner/page.tsx`, `app/(admin)/branch-statement/page.tsx`, `components/closings/MonthlySettlement.tsx`, `components/cash/CashActivityReport.tsx`, and the cashier `components/cash/CashActivityReport.tsx` and `app/cash/print/page.tsx`: labels for the new kinds and movement types (WP6/WP7).

## 5. Backend endpoints

**Cities** (`modules/cities/cities.controller.ts`, WP2):

| Route | Permission | Behaviour |
|---|---|---|
| GET `/cities` | `cities.view`, `cities.manage`, `cash.view`, `remittances.view` | Cities in scope, with branches and, when allowed, box balance |
| GET `/cities/:id` | same | Detail: staff, franchise terms, commission |
| POST `/cities` | `cities.manage` + `cities.all` | Creates the city and its CITY CashBox «صندوق <name>» |
| PATCH `/cities/:id` | `cities.manage` | Name, code, kind, status, terms, commission. Suspending is refused while the city has a balance or pending transfers |
| PUT `/cities/:id/staff` | `cities.manage` | `[{userId, role}]` replaces the list; validates the users are staff |
| GET `/auth/me` (extended) | none | Adds `cities`, `ranks[]`, `allCities` |
| PATCH `/users/:id/access` (extended) | existing | Accepts `rankIds[]`; first entry is primary |

**Cash, extended** (`cash.controller.ts`, WP3):

| Route | Change |
|---|---|
| GET `/cash/branches?cityId=` | Filtered to the city or city scope |
| POST / PATCH `/cash/branches` | Accept `cityId` and `code`. Create makes the BRANCH CashBox. Moving to another city is refused with open sessions or pending transfers, and moves the box parent |
| GET `/cash/branches/:id/overview` | Adds `box {id,name,cashCap,balance,overCap}`, `city {id,name,code}`, `pendingFundings[]`. The MAIN box display name is «صندوق <branch>» |
| GET `/cash/branches/:id/custodies` | Each row gains `box` («صندوق الفرع» / «صندوق <cashier>») from `issuedSession.kind` and `holderName` |

**City box** (`cash/city-box.controller.ts`, WP3):

| Route | Permission | Behaviour |
|---|---|---|
| GET `/city-box/:cityId/overview` | `city_box.view` | Balance, cap/over-cap, branch remittances awaiting receipt, outgoing pending, each branch's box balance and unremitted drawers, month totals, pending expense approvals count |
| GET `/city-box/:cityId/entries?page&from&to` | `city_box.view` | Ledger with links |
| POST `/city-box/:cityId/counts` | `city_box.operate` | `{counted, note}`; difference → COUNT_SHORTAGE/SURPLUS entry; reason required when ≠ 0 |
| GET `/city-box/:cityId/counts` | `city_box.view` | Count history |

**Boxes** (`cash/cash-boxes.controller.ts`, WP3):

| Route | Permission | Behaviour |
|---|---|---|
| GET `/cash-boxes/tree?cityId=` | `cash.overview` (or `city_box.view` limited to own city) | City → branch → cashier boxes with live balance, cap, overCap, pending transfers |
| PATCH `/cash-boxes/:id` | `expense_settings.manage` | `cashCap`, `spendLimit`, `dailyLimit`, `responsibleId`, `status`, `name` |

**Transfers** (`cash/cash-transfers.controller.ts`, WP3; all take the Branch/City locks):

| Route | Permission | Behaviour |
|---|---|---|
| GET `/cash-transfers?cityId&branchId&kind&status&page` | `remittances.view`, `remittances.create`, `city_box.view`, `owner.confirm` | Scoped list with serial, from→to, status label |
| GET `/cash-transfers/:id` | same | Detail with drawers, attachments, reversals |
| POST `/cash-transfers/branch-to-city` | `remittances.create` | `{branchId, sessionIds?, note, idempotencyKey}` |
| POST `/cash-transfers/branch-to-bank` | `remittances.create` | Multipart slip required |
| POST `/cash-transfers/city-to-branch` | `city_box.operate` | `{cityId, branchId, amount, note, idempotencyKey}`; the branch must belong to the city |
| POST `/cash-transfers/city-to-owner` | `city_box.operate` | Multipart: `{cityId, amount, method, note}`; slip required for bank |
| POST `/cash-transfers/:id/receive` | `city_box.operate` (city receiving) or `cash.operate` + `managesBranch` (branch receiving) | `{receivedAmount, note}`; note required on a difference. The receiver cannot be the sender |
| POST `/cash-transfers/:id/cancel` | sender, `remittances.match`, or `city_box.operate` | Only while PENDING |
| POST `/cash-transfers/:id/reverse` | `cash.reverse` | `{amount, reason}` |
| Existing `/remittances/:id/code\|confirm\|reject\|match\|justify` | unchanged | Work for CITY_TO_OWNER, CITY_TO_BANK and legacy rows |
| Existing POST `/remittances` | unchanged | Kept for old clients; CASH_HANDOVER from a branch now means to the city |

**Expenses** (WP4):

| Route | Permission | Behaviour |
|---|---|---|
| GET `/expense-items` | `expenses.view`, `expenses.manage`, `city_box.expenses`, `bookings.create` | Filterable by `level` |
| POST / PATCH `/expense-items` | `expense_settings.manage` | No delete; `isActive:false` instead |
| GET / PUT `/cash-box-settings` | `expense_settings.manage` | Policy JSON |
| POST `/general-expenses` (extended) | existing | See below |
| GET `/general-expenses` (extended) | existing | Adds `cityId`, `boxId`, `status` filters |
| GET `/general-expenses/pending` | `expenses.approve_city`, `expenses.approve_owner` | Approval queue |
| POST `/general-expenses/:id/approve` | approver level | Money moves now (branch drawer must be open today, or the city box); recorded with approver and time |
| POST `/general-expenses/:id/reject` | approver level | `{reason}`; nothing moves |
| POST `/general-expenses/:id/void` | existing | Reversal also works for city-box expenses |

Behaviour of the extended POST `/general-expenses` (body adds `itemId`, `boxLevel?`, `cityId?`, `spentById?`):
- **Box resolution:**
  - the caller's open cashier box: the item must allow CASHIER and `tripId` is required; the cashier daily limit applies;
  - else the branch main box when the caller `managesBranch`;
  - else the city box when `boxLevel=CITY` and the caller has `city_box.expenses` and is in the city.
- An invoice attachment is required at or above `invoiceRequiredAbove`.
- Above the box `spendLimit` (or the policy default), the expense is saved as `PENDING_APPROVAL` with `approver` = CITY_MANAGER (branch) or OWNER (city). No money moves.

**City filters, trips, dues, closings** (WP5):
- Every financial report accepts `cityId`, validated against scope and converted to the branch set: `/reports/*`, `/settlement/monthly`, `/settlement/performance` (`groupBy=branch|city`, `period=MONTH|QUARTER|YEAR`), `/settlement/financial-indicators`, `/branch-statement*`, `/closings/preview`, `/closings`, `/fixed-expenses*`, `/payments`, `/cancellations`, `/trip-accounts*`, `/cash/activity-report*`, `/dashboard*`.
- `/trips` lists for city-restricted users add `ownerCityId ∈ cityIds`. Trip create/edit takes `ownerCityId`: only `cities.all` may choose; otherwise it is forced to the creator's city.
- Booking creation (3 sites) sets `sellingCityId` = branch.cityId and `cashierSessionId` = the drawer used.
- GET `/intercity-dues?cityId&month&status` (`intercity.view`) and GET `/intercity-dues/summary?month` (seller × owner matrix).
- POST `/intercity-dues/sync?month` (`city_closing.approve`): an idempotent delta reconciliation after cancellations and refunds.
- City closings:
  - GET `/city-closings/preview?cityId&month` (`city_closing.view`)
  - GET `/city-closings?cityId`
  - POST `/city-closings` (`city_closing.approve`): saves the figures
  - POST `/city-closings/:id/owner-approve` (`owner.confirm`): locks the month and marks its dues SETTLED
  - POST `/city-closings/:id/void` (`owner.confirm`, reason)
  - POST `/city-closings/:id/adjustments` (`owner.confirm`)
- Month lock helper `assertCityMonthOpen(db, cityId, day)`, alongside the existing `period-lock.ts`. Called by transfer create/receive, city entries, and general expense create/approve/void.

**City closing lines:**
- City sales (bookings sold by the city's branches).
- Trip profit of the city's own trips (`TripProfitPosting` for `ownerCityId`).
- Minus branch expenses, city expenses and trip expenses.
- Inter-city: dues the city owes (it sold others' trips) and dues owed to it (others sold its trips), net.
- Owner bus rent: for trips on company buses (`bus.officeId` null), internal for an OWNED city and payable for a FRANCHISE city.
- Franchise only: % of sales, monthly marketing (500), setup instalment (`min(setupInstalment, setupFeeTotal − instalments in earlier approved closings)`), agent office rent.
- Result: net, and due to the owner.

**Inter-city due on sale:** a helper `recordIntercityDue(tx, bookingId)` in `common/utils/intercity.util.ts`. It runs when `booking.sellingCityId ≠ trip.ownerCityId`:
- `amount` = the booking's held money;
- `commission` = PERCENT × amount, or PER_SEAT × active seats, per the selling city's settings;
- `due = amount − commission`; `month` = the Riyadh month of creation.

## 6. Pages

### Panel (`durob-admin` only)
1. `app/(admin)/cash/page.tsx`, modified:
   - A city select before the branch select (around L367), hidden when the user has one city.
   - The box title becomes «صندوق <branch>».
   - Button «توريد لصندوق المدينة» next to the box closing; the dialog lists unremitted closed drawers, with a bank-deposit option and slip.
   - An «تمويل وارد من صندوق المدينة» card with a receive/count dialog.
   - An over-cap banner.
   - A «الصندوق» column in the custody log.
   - Display labels for the 2 new movement types.
2. `app/(admin)/cash/city/page.tsx`, new, styled like /cash:
   - balance card with cap and alert;
   - «توريدات الفروع بانتظار الاستلام» with a receive dialog (counted amount → difference);
   - «تمويل فرع» dialog;
   - «مصروفات المدينة» (add/list/pending);
   - movement log;
   - «جرد/إقفال الصندوق»;
   - «توريد للمالك» (cash with OTP, or bank with slip);
   - transfers history with serial numbers.
3. `app/(admin)/cash/overview/page.tsx`, new: owner tree with live balances, pending transfers, boxes over cap, and inline cap editing.
4. `app/(admin)/remittances/page.tsx`: becomes «التحويلات والتوريدات», with city and kind filters, serial, from→to, kind-aware actions, and reverse.
5. `app/(admin)/owner/page.tsx`: confirms CITY_TO_OWNER rows; per-city cash cards.
6. `app/(admin)/cities/page.tsx`, new «إدارة المدن»: CRUD, staff multi-select (managers/treasurers), franchise terms, commission. Linked from `branches/page.tsx`.
7. `components/BranchFormDialog.tsx` and `app/(admin)/branches/page.tsx` / `[id]/page.tsx`: city select and code.
8. `app/(admin)/expenses/page.tsx`: item select, box shown, trip link, invoice-threshold hint, status badges, «بانتظار الاعتماد» tab with approve/reject, city filter.
9. `app/(admin)/settings/cash-boxes/page.tsx`, new «إعدادات المصاريف والصناديق»: item chart (levels, trip-required), limits, invoice threshold, approvers, per-box caps.
10. `app/(admin)/intercity-dues/page.tsx`, new.
11. `app/(admin)/closings/city/page.tsx`, new «تصفية المدن»: preview, approve, owner approve, adjustments, print.
12. City filter (new shared `components/CityFilter.tsx`, placed above the branch filter) on: `branch-performance` (plus a city comparison view and month/quarter/year), `branch-statement`, `closings`, `reports`, `fixed-expenses`, `payments`, `cancellations`, `trip-accounts`, `cash/report`, `dashboard`, `collections`, `components/TripBranchFilter.tsx`.
13. `components/TripForm.tsx`: owner city select (only with `cities.all`). The trips list gets a city filter.
14. `components/AccessDialog.tsx` and `app/(admin)/users/[id]/edit/page.tsx`: primary rank plus additional ranks (chips). `app/(admin)/employees/page.tsx` shows all ranks.
15. `components/AppSidebar.tsx` (L167–243): add صندوق المدينة, شجرة الصناديق, إدارة المدن, المستحقات بين المدن, تصفية المدن, إعدادات المصاريف والصناديق; rename التوريدات to التحويلات والتوريدات. `lib/permissions.tsx` (L32–62): page→permission entries for the new routes.

### Cashier app (`durob-cashier/web`, static export, query-param pages)
1. `app/cash/page.tsx`: city filter, branch-box naming, «توريد لصندوق المدينة», incoming fundings, cap banner, custody «الصندوق» column. `app/cash/print/page.tsx`: labels.
2. `app/cash/city/page.tsx`, new (mirrors panel item 2).
3. `app/cash/overview/page.tsx`, new.
4. `app/transfers/page.tsx`, new: the cashier has no remittances page today, so this is the transfers register, including the city→owner OTP flow when the user holds `owner.confirm`.
5. `app/cities/page.tsx`, new (إدارة المدن), and branch city/code wherever branches are edited (check `components/branch`).
6. `app/expenses/page.tsx`: items, trip-mandatory for the cashier box, pending approvals. `app/expenses/settings/page.tsx`, new.
7. `app/intercity-dues/page.tsx` and `app/city-closing/page.tsx`, new.
8. City filter on the finance pages that exist: `collections`, `trip-accounts`, `payments`, `invoices`, `inventory`, `dashboard`, `components/TripBranchFilter.tsx`.
9. `components/TripForm.tsx`: owner city. `app/users/edit/page.tsx`: multiple ranks.
10. `components/cashier/CashierShell.tsx` NAV (L57–123) and `components/cashier/access.ts` (L52, L60): new entries and permissions. `components/cash/CashActivityReport.tsx`: labels.

## 7. Work packages

Order: **WP1 → (WP2 ∥ WP3) → (WP4 ∥ WP5) → (WP6 ∥ WP7)**. WP6 and WP7 may start their cash and city pages as soon as WP3 is done. No two parallel packages own the same file. A file owned by a sequential predecessor may be touched later only by its listed new owner.

Every package must re-read a file right before editing it, because other sessions edit concurrently, and keep diffs minimal.

**Verification commands:**
- Backend:
  - `cd backend && npx prisma format && DATABASE_URL=postgresql://u:p@localhost:5432/x npx prisma validate && npx prisma generate && npx tsc --noEmit -p tsconfig.json && npm run build`
- Panel:
  - `cd durob-admin && npx tsc --noEmit && npm run lint && npm run build`
- Cashier:
  - `cd durob-cashier/web && npx tsc --noEmit && npm run lint && npm run build`
  - `cd durob-cashier && npm run check`

There is no local Postgres, so `test:e2e` is not runnable. Review the migration SQL by eye.

**WP1: Foundation (blocking)**
- Owns:
  - `backend/prisma/schema.prisma` and the new migration folder
  - `backend/src/common/permissions.ts`: keys, labels, `GROUP_APPS`, `RANK_FIELDS`, `PERMISSION_USER_SELECT`, `holdsPermissionWhere`, multi-rank `permissionsOf`
  - `backend/src/common/notification-catalog.ts`: `CITY_TRANSFER_SENT`, `CITY_TRANSFER_RECEIVED`, `CITY_TRANSFER_DIFFERENCE`, `CITY_FUNDING_SENT`, `EXPENSE_PENDING_APPROVAL`, `EXPENSE_DECIDED`, `BOX_OVER_CAP`, `CITY_CLOSING_READY`, with ar/en/ur translations like `REMITTANCE_SUBMITTED` at L1635
  - `backend/src/common/utils/city-scope.util.ts` (new, complete)
  - `backend/src/app.module.ts`
  - skeleton files registered in modules: `modules/cities/cities.module.ts`, `cities.service.ts`, `cities.controller.ts`; `modules/cash/city-box.service.ts`, `cash-transfers.service.ts`, `cash-boxes.service.ts`, and their controllers in `cash.module.ts`; `modules/closings/expense-items.service.ts`, `expense-policy.service.ts`, `expense-items.controller.ts` in `closings.module.ts`; `modules/intercity/intercity.module.ts`, `intercity-dues.service.ts`, `city-closings.service.ts`, `intercity.controller.ts`. Each is an empty `@Injectable`/`@Controller` class. `cash.module.ts` and `closings.module.ts` are then final; later WPs do not edit them.
  - The mechanical multi-rank swap in every file listed in section 1.8.
  - Compile fixes for the nullable `branchId` and the new enum values: `remittances.service.ts` (shape and labels), `branch-statement-details.service.ts` (`MOVEMENT_LABELS`/`MOVEMENT_SIGN`), `branch-statement.service.ts`, `settlement.service.ts` (`?.` only).
  - `system-reset.module.ts`.
- Done when: all backend commands pass, the build is behaviour-neutral, and the migration file is complete.

**WP2: Access and city isolation (after WP1; parallel with WP3)**
- Owns:
  - `auth/jwt.strategy.ts`: `cityIds` and `cityBranchIds` on `req.user`
  - `auth/auth.service.ts` and `auth/auth.controller.ts`: me, session-branches by city
  - `common/utils/branch-scope.util.ts`: the new `branchLimitOf` variant, `branchFilter`, `cityId` support
  - `common/utils/branch-city.util.ts`
  - `common/guards/branch-access.guard.ts` and `common/guards/trip-scope.guard.ts`
  - `common/decorators/auth.decorators.ts`: `@SellsForeignTrips`
  - `common/services/notifications.service.ts`: city audience
  - `users/users.service.ts` and `users/users.controller.ts`: `rankIds`
  - `ranks/ranks.module.ts`: count extra holders and block rank delete
  - `branches/branches.service.ts` and `branches/branches.controller.ts`
  - `branches/branch-bookings.controller.ts` and `branches/booking-additions.controller.ts`: decorators only
  - `modules/cities/*` service, controller and DTO (CRUD and staff)
- Behaviour must be unchanged for Yanbu-only data.

**WP3: Boxes and transfers, steps 2–3 (after WP1; parallel with WP2)**
- Owns:
  - `cash/cash.service.ts`, `cash/cash.controller.ts`, `cash/cash.dto.ts`
  - `cash/city-box.service.ts` and its controller
  - `cash/cash-transfers.service.ts`, its controller, and `cash-transfers.dto.ts`
  - `cash/cash-boxes.service.ts` and its controller
  - `cash/transfer-serial.util.ts`
  - `closings/remittances.service.ts`
- `cash.service` changes:
  - `balanceOf`/`linesOf` new terms;
  - `listBranches`, `assertBranchAccess`, `openDrawerBalances`, `custodiesOf` use `actor.cityBranchIds`;
  - `createBranch`/`updateBranch` take city and code and maintain CashBox;
  - `openCashierBox` ensures a CASHIER CashBox;
  - overview additions and the custody box column;
  - `generalExpenseMovement` takes an extra `{tripId}`, refuses a cashier box without a trip, and names the box «صندوق <branch>»;
  - export `branchSafeBalance`, `fundingMovement` and `cityTransferMovement`;
  - export a `CityBoxService.entry(tx, …)` API for WP4.

**WP4: Expenses, step 4 (after WP3; parallel with WP5)**
- Owns:
  - `closings/general-expenses.service.ts`, `closings/closings.controller.ts`, `closings/closings.dto.ts` (also adds `cityId?` to `ClosingQuery` and `GeneralExpensesQuery` for WP5 to consume)
  - `closings/expense-items.service.ts`, `closings/expense-policy.service.ts`, `closings/expense-items.controller.ts`
- Covers: items CRUD, policy, cap/limit checks, pending/approve/reject, city-box expenses, cashier daily limit, invoice threshold, and the status filter in its own list.

**WP5: City filters, trips and bookings, dues and city closing, steps 5–6 (after WP2 and WP3; parallel with WP4)**
- Owns:
  - `reports/reports.service.ts`, `reports/reports.dto.ts`, `reports/reports.controller.ts`
  - `closings/settlement.service.ts`, `settlement.controller.ts`, `settlement.dto.ts`
  - `closings/branch-statement.service.ts`, `branch-statement-details.service.ts`, `closings.service.ts`, `financial-indicators.service.ts`, `fixed-expenses.service.ts`, `cash-activity.service.ts`, `branch-columns.util.ts`, `period-lock.ts`
  - `invoices/trip-accounts.service.ts`
  - `trips/trips.service.ts` and the trips DTO/controller
  - `bookings/bookings.service.ts` and `bookings/bookings-admin.service.ts`
  - `branches/branch-bookings.service.ts` and `branches/booking-additions.service.ts`: `sellingCityId`, `cashierSessionId`, `recordIntercityDue`
  - `payments/payments.service.ts` and `payments/cancellations.service.ts`
  - `dashboard/dashboard.module.ts`
  - `common/utils/intercity.util.ts`
  - `modules/intercity/*`
- Also: `status:'APPROVED'` on every `generalExpense` read in its files (settlement, closings ×2, branch-statement ×2, cash-activity, financial-indicators, trip-accounts), kind filters per section 4, and performance by city.

**WP6: Panel (after WP3 for the cash pages; after WP4 and WP5 for the rest)**
- Owns every `durob-admin/` file named in section 6 Panel, plus the new `components/CityFilter.tsx`, `components/cash/CityBoxPanels.tsx`, `components/cash/TransferDialogs.tsx`.
- If split in two: P6a takes cash, transfers, cities, overview, sidebar and `lib/permissions.tsx`; P6b takes expenses, settings, dues, closings, the report filters and the access dialog.

**WP7: Cashier web (same timing as WP6)**
- Owns every `durob-cashier/web/` file named in section 6 Cashier, plus new `components/cash/*` and `components/CityFilter.tsx`.
- Do not touch `durob-admin-next-16.4.6`.

## 8. Open risks and questions for the user

1. **Selling another city's trips vs. "never sees another city's trips":** the seller must load the trip to sell it. The proposal is that sales routes (`@SellsForeignTrips`) stay open while management, finance, manifests and reports are blocked. Confirm.
2. **Who are Yanbu's city treasurers and managers at go-live?** Until `CityStaff` is set, only owner/admin can receive branch remittances, so branch remitting stalls.
3. **Branch codes:** confirm ARB / HDQ / BHR / TST for الاربعين / الحدائق / حي البحر / الاختبار, and the cashier box naming: «كاشير N — فرع» numbering or the cashier's name?
4. **The cashier "trip expenses only" rule** changes current /cash behaviour for cashier general expenses without a trip. Apply it now, or only once the box settings say so?
5. **Inter-city due basis and month:** the amount the booking holds (after refunds) or its price; VAT inclusive or not; is the % of sales on gross or net of VAT; settle by booking month (proposed) or trip departure month?
6. **Shortages on city→branch funding and city box counts:** custody on which person (city responsible)? Custody requires a branch today.
7. **Head-office costs (`adminShare`)** are spread over all branches company-wide (settlement.service L221–231). Should franchise cities be excluded and their franchise fees charged instead?
8. **Pending legacy owner remittances** (BRANCH_TO_OWNER) at migration: they stay with the owner flow. Confirm.
9. **Concurrency:** no git and other sessions are editing. The migration timestamp must be chosen at write time, and `schema.prisma`/`permissions.ts` must be re-read immediately before editing.
10. **Request cost:** `jwt.strategy` now does extra city lookups on every request. Redis caching is recommended.
11. **Return type change:** `branchLimitOf` now fails closed to the own branch for city-restricted users until each of its 18 consumer files moves to `branchIds`. WP5 must cover them all, or a city manager sees only their own branch in some reports.

### Critical files for implementation
- `d:\Projects\Durob Al Hijra\backend\prisma\schema.prisma`
- `d:\Projects\Durob Al Hijra\backend\src\modules\cash\cash.service.ts`
- `d:\Projects\Durob Al Hijra\backend\src\modules\closings\remittances.service.ts`
- `d:\Projects\Durob Al Hijra\backend\src\common\permissions.ts`
- `d:\Projects\Durob Al Hijra\backend\src\common\utils\branch-scope.util.ts`
- `d:\Projects\Durob Al Hijra\backend\src\modules\closings\settlement.service.ts`

## 9. Reviewer decisions (binding for implementers, 2026-12-13)
- Q1: sale routes stay open for other cities' trips (@SellsForeignTrips); management/finance/manifests/reports blocked by city.
- Q2: until CityStaff is set, owner/admin (cities.all) can receive branch transfers.
- Q3: do NOT invent branch codes in the migration; serial falls back to `B<n>`; admin sets codes from the branch form. Cashier box name = «كاشير <cashier name> — <branch name>».
- Q4: the cashier "trip expenses only" rule is a policy flag `cashierTripOnly` in cashBoxPolicy, default false, so /cash behaves exactly as before until the owner turns it on.
- Q5: inter-city due amount = money the booking holds (after refunds), VAT-inclusive; month = Riyadh month of booking creation; deltas on later change.
- Q6: shortage on city→branch funding / city count → custody on the sending city box's responsible person (or the sender), branchId = receiving branch (count: first branch of the city by name).
- Q7: adminShare spreads over OWNED cities' branches only; franchise cities pay their fees instead.
- Q8: legacy pending BRANCH_TO_OWNER remittances stay in the owner flow.
- Never delete financial rows; no delete buttons. All UI text Arabic. Re-read any file right before editing (other sessions edit concurrently). Edit durob-admin only, never durob-admin-next-16.4.6.

## 10. Client design screens (backend/docs/city-cash-design/*.png) — binding for pages
They are a MODEL: keep the panel's own identity (existing components, colours, fonts, cards, tables), but match structure, sections, columns, texts and behaviour below. User also confirmed: city managers/treasurers are chosen by the owner from employees (CityStaff).

### Sidebar group «المالية» order
شجرة الصناديق · صندوق المدينة · صندوق الفرع والعهد (= existing /cash) · المصاريف · التصفية الشهرية · المستحقات بين المدن.

### expense-settings.png — «إعدادات المصاريف والصناديق» (breadcrumb الإعدادات · المالية)
- Subtitle: «مصاريف الرحلة تُصرف من صندوق الكاشير، والمصاريف العامة من صندوق الفرع». Top-left: select «تُطبّق على: كل فروع ينبع» (scope = a city = all its branches, or one branch override) + «حفظ الإعدادات».
- Main card «من أي صندوق يُصرف كل بند؟» (hint: بنود «رحلة» تُربط برحلة إلزامياً وتدخل في ربحها. بنود «عام» لا تُصرف من الكاشير أبداً) + «+ بند جديد». Table: البند | النوع (badge رحلة / عام) | يُصرف من (segmented: صندوق الكاشير / صندوق الفرع / صندوق المدينة; ONE box per item; cashier option disabled for عام items). Seed items: وقود الرحلة، رسوم وتصاريح الطريق، ماء ووجبات الركاب، مصروف مشرف الرحلة، إصلاح طارئ أثناء الرحلة (all رحلة → cashier); إيجار المكتب (يُسجَّل آلياً)، كهرباء وماء، ضيافة المكتب، قرطاسية ومطبوعات (عام → branch); تسويق المدينة (عام → city).
- Side card «قواعد صندوق الكاشير»: toggles — السماح بصرف مصاريف الرحلات (من نقد الكاشير مباشرة، بسند) · ربط كل مصروف برحلة إلزامياً (ليدخل في ربح الرحلة) · رحلات اليوم والقادمة فقط (لا صرف على رحلة مُقفلة) · منع المصاريف العامة من الكاشير (تُصرف من صندوق الفرع). Inputs: حد المصروف الواحد، الحد اليومي للكاشير، فاتورة إلزامية فوق، فوق الحد يعتمده (select, e.g. أمين صندوق الفرع).
- Side card «قواعد صندوق الفرع»: الصرف بدون موافقة حتى، فاتورة إلزامية فوق; note «فوق الحد يبقى المصروف "بانتظار اعتماد مدير المدينة" ولا يُخصم قبل الموافقة».
- (City box limit → owner approval; put a third card «قواعد صندوق المدينة» in the same style.)
- Bottom preview strip «هكذا يراها الكاشير — زر «مصروف رحلة» في صندوق الكاشير»: trip select (e.g. DR001 — ينبع ← مكة), item select (only رحلة items allowed for cashier), amount, button «صرف + إرفاق فاتورة». The cashier's /cash gets that «مصروف رحلة» button.
=> Data consequences: ExpenseItem has `kind TRIP|GENERAL` and a single `box CashBoxLevel` (not levels[]); policy is per city with optional per-branch override (JSON), keys: cashierTripExpensesAllowed, cashierTripRequired, cashierOpenTripsOnly, cashierNoGeneral, cashierSingleLimit, cashierDailyLimit, cashierInvoiceAbove, cashierAboveApprover (BRANCH_TREASURER|CITY_MANAGER|OWNER), branchSpendLimit, branchInvoiceAbove, citySpendLimit, cityInvoiceAbove. Defaults must keep current /cash behaviour (cashierNoGeneral=false etc.).

### branch-to-city-transfer.png — transfer voucher page/dialog
- Kicker «سند توريد · YNB-ARB-TR-000142», title «توريد صندوق الاربعين ← صندوق ينبع». Stepper: 1 إرسال من الفرع · 2 العدّ والاستلام · 3 مُستلَم.
- Step 1 card «أمين صندوق الفرع يُرسل التوريد»: three figures — رصيد الفرع المتوقع (4,920), يبقى كفكّة في الفرع (1,820), المبلغ المورَّد (3,100, highlighted, editable). Fields: طريقة التوريد (نقد يُسلَّم باليد لصندوق المدينة / إيداع بنكي + إيصال), ملاحظة. Warning strip «يُخصم المبلغ من صندوق الفرع فور الإرسال، ولا يُضاف لصندوق المدينة إلا بعد العدّ وتأكيد الاستلام». Button «إرسال التوريد».
=> The primary branch→city flow is AMOUNT-based from the branch's current (open) main box: a CITY_TRANSFER_OUT movement of the chosen amount at send, the rest stays as float. When the main box is closed, fall back to the drawer-based remittance (closed unremitted drawers, as today). Step 2 = city treasurer enters counted amount; step 3 shows received / received with difference.

### city-box.png — «صندوق ينبع» (/cash/city)
- Kicker «صندوق المدينة», title «صندوق ينبع», subtitle «يستلم توريدات فروع ينبع فقط، ويموّلها، ويورّد مستحق المالك في التصفية الشهرية». Actions: city select «المدينة: ينبع», «تمويل فرع», «+ مصروف مدينة».
- 4 KPI cards: الرصيد الآن (18,450 ر.س, «سقف النقد 25,000 ر.س», primary dark card) · توريدات بانتظار الاستلام (3 · 6,200 ر.س, «لا تُضاف للرصيد قبل العدّ») · مصاريف المدينة — <month> (2,350, «4 سندات · 1 بانتظار اعتماد المالك») · مستحق للمالك حتى الآن (41,800, «يُورَّد في تصفية <month>»).
- Table «توريدات الفروع بانتظار الاستلام» (hint «عُدّ النقد واكتب المستلَم: الفرق يُسجَّل على مسؤول الفرع»): رقم السند | الفرع | أرسلها | وقت الإرسال | المبلغ المرسل | المبلغ المستلم (input) | «تأكيد الاستلام».
- «صناديق فروع ينبع» + link «عرض الشجرة كاملة»: card per branch: name, status badge (مفتوح / قرب السقف), balance, cap progress bar, «N كاشير مفتوح» / «لا كاشير», «آخر توريد اليوم» / «لا توريدات».
- «سجل حركة صندوق ينبع» (hint «لا يُحذف أي سطر؛ التصحيح بسند عكسي يذكر سببه»): التاريخ | رقم السند | الحركة (badge: مصروف مدينة / توريد فرع / تمويل فرع / إيداع بنكي) | من / إلى | البيان | المبلغ (± coloured) | الرصيد (running).
=> Serial codes per kind: TR (branch remit), FN (funding), EX (expense), BK (bank deposit); city-origin rows use CTY as branch part, e.g. YNB-CTY-EX-000031, YNB-CTY-FN-000012, YNB-CTY-BK-000009. GeneralExpense paid from a box gets a serial too.

### boxes-tree.png — «شجرة الصناديق» (/cash/overview, breadcrumb المالية · عرض المالك)
- Subtitle «كل صناديق كل المدن ورصيدها الآن، من الكاشير حتى المدينة». Actions «فتح صندوق ينبع» (→ /cash/city?cityId=) and «+ إضافة مدينة».
- Top node: «صندوق المالك — الإدارة العامة» with «النقد في كل الصناديق» total. Under it one column per city: card «صندوق <city>» + badge مملوكة / فرنشايز + «المسؤول: <names>» (or «الوكيل: …») + «رصيد صندوق المدينة». Chips: «N توريدات بانتظار الاستلام», «مستحق المالك: …» (franchise: «نسبة + إيجار باصات + 500 تسويق»). Then branch cards: name, status (مفتوح / قرب السقف), balance, cashier chips «كاشير 1 · 1,340».
- Bottom card «المستحقات بين المدن — <month>» («مقاعد بيعت في مدينة على رحلة تملكها مدينة أخرى؛ تُسوّى في التصفية دون نقل نقد»): tiles per pair (ينبع ← لصالح أملج …) and «الصافي لصالح ينبع».

## 11. Done so far (implementation notes)
- WP1 done: migration 20270205090000_city_cash_boxes; Branch→City relation `cityRef`; one shared serial counter per city (City.transferSeq); ExpenseItem kind TRIP|GENERAL + single `box`; City/Branch `boxPolicy` Json (null = inherit, global setting `cashBoxPolicy`); ExpenseApprover BRANCH_TREASURER|CITY_MANAGER|OWNER. Permissions are now per program (panel / cashier: / team:) — another session's change.
- WP2 done: req.user.cityIds / cityBranchIds (null = all cities); getMe adds ranks[] {id,name,primary}, allCities, cities[] {id,name,code,kind,status,role}, branch.cityId; sessionBranches adds cityId/cityName/cityCode + allCities. branchLimitOf → { all:true } | { all:false; branchId; branchIds; cityIds }; helpers branchFilter, scopedBranchIds(db, actor, {branchId?, cityId?}, perms) (undefined = no filter, null = head office). @SellsForeignTrips() on sale routes. notifications.toStaff(..., { cityId }). PATCH /users/:id/access takes rankIds[] (first = primary); USER_SELECT returns extraRanks. Ranks list: `holders` total + _count.extraHolders. Cities API: GET/POST/PATCH /cities, GET /cities/:id, PUT /cities/:id/staff {staff:[{userId, role}]}; owner terms (kind/status/fees/commission) need every-city access.
- WP5 must migrate to branchIds: closings/{branch-statement-details, branch-statement, cash-activity, closings, financial-indicators, fixed-expenses, settlement}.service.ts, dashboard/dashboard.module.ts, finance-vouchers/companies.service.ts, invoices/{invoices, trip-accounts}.service.ts, payments/{payments, cancellations}.service.ts, reports/reports.service.ts, stays/stays.service.ts, supplier-requests/supplier-requests.service.ts, users/staff-achievements.service.ts, users/users.service.ts getEmployees (WP4: general-expenses). financial-indicators currently refuses city-restricted users. If the counter's sale flow loads /trips/admin/:id or /trips/:id for another city's trip, add @SellsForeignTrips() there.

## 12. WP3 done — API for pages (amounts in riyals)
- Helpers for WP4/WP5: CityBoxService.entry(tx, actor, { cityId, type, amount, remittanceId?, generalExpenseId?, countId?, reversesId?, reason? }) → { entry, box, balanceBefore, balanceAfter } (locks City itself; lock order Branch then City; refuses out above balance; BOX_OVER_CAP). CityBoxService: lockCity, balance (halalas), isOperator, assertOperator, assertView, staffIds, shortageCustody. Serial: nextCitySerial(tx, cityId, 'TR'|'FN'|'BK'|'EX', branch|null). cash-box.util.ts: cityBoxOf, ensureBranchBox, ensureCashierBox, cityBoxBalance, capFigures, branchBoxName, cashierBoxName, cityBoxName, actorCityAccess. CashService: branchSafeBalance(db, branchId) → {balance halalas, open, sessionId}; cityTransferMovement; fundingMovement; generalExpenseMovement(... , { tripId?, cashierTripOnly? }) 8th arg. RemittancesService.periodFigures adds byCity, pendingOwner, pendingCity.
- /cash-transfers: GET / ?cityId&branchId&kind&status&page → {page,pageSize,total,items[{id,serial,code,kind,kindLabel,cityId,branchId,branchName,toBranchId,toBranchName,fromName,toName,method,methodLabel,amount,status,statusLabel,receivedAmount,difference,unexplained,note,reason,reverses,reversed,reversedAmount,reversals[],shortageCustody,createdByName,createdAt,confirmedByName,confirmedAt,attachments,actions{receive,cancel,reverse}}]}; GET /branch-to-city/preview?branchId → {mode:'AMOUNT'|'DRAWERS', branch, city, fromBox{id,name,cashCap}, toBox{id,name}, canSend, sessionId, expectedBalance, spendable, suggestedAmount, drawers[{id,businessDate,amount}], drawersTotal}; GET /:id (+drawers[], movements[], cityEntries[]); POST /branch-to-city (multipart `receipts`) {branchId, amount?, method CASH_HANDOVER|BANK_DEPOSIT, sessionIds?, note?, idempotencyKey}; POST /city-to-branch {cityId, branchId, amount, note?, idempotencyKey}; POST /city-to-owner (multipart `receipts`) {cityId, amount, method, note?, idempotencyKey} (cash → existing /remittances/:id/code|confirm|reject, bank → /remittances/:id/match); POST /:id/receive {receivedAmount, note?} → {success,status,difference,custodyId}; POST /:id/cancel {reason} (PENDING only); POST /:id/reverse {amount, reason} (cash.reverse).
- /city-box/:cityId: GET /overview → {city, staff[{userId,name,role}], canOperate, box{id,name,status,responsibleId,spendLimit,balance,cashCap,overCap,nearCap}, pendingIncoming{count,amount,items[{id,serial,branchId,branchName,fromName,method,amount,note,createdById,createdByName,createdAt,canReceive}]}, pendingOutgoing[], expenses{month,count,amount,pendingApproval}, dueToOwner(null until WP5), branches[{branchId,branchName,code,isActive,box,balance,cashCap,overCap,nearCap,open,cashiers[{sessionId,boxId,holderId,holderName,name,balance,cashCap,overCap,nearCap}],openCashiers,cashTotal,lastTransferAt,pendingOutgoing{count,amount}}]}; GET /entries ?page&limit&from&to → {box,page,limit,total,items[{id,number,createdAt,type,label,serial,counterpart,description,amount,delta,balance,createdByName,...}]} newest first, balance = running after line; GET /counts; POST /counts {counted, expected?, note?}.
- /cash-boxes: GET /tree ?cityId → {owner{name,total}, cities[{id,name,code,kind,status,staff[],box{...},pendingIncoming{count,amount},pendingToOwner{count,amount},dueToOwner,branches[...],cashTotal}]}; PATCH /:id {name?, cashCap?, spendLimit?, dailyLimit?, responsibleId?, status?}.
- /cash: GET /cash/branches ?cityId (rows gain cityRef{id,name,code,kind}); POST/PATCH /cash/branches accept cityId, code; GET /cash/branches/:id/overview adds mainBoxName, city, box{id,name,status,responsibleId,cashCap,balance,open,overCap,nearCap,lastTransferAt}, cityBox{id,name}, pendingFundings[], outgoingTransfers[], lines.cityFunding / lines.cityTransfers; custody rows gain `box`.
- /remittances summary adds pendingCity and cityBoxes[{cityId,cityName,cityCode,boxId,boxName,balance,pendingFromBranches,pendingToOwner}].

## 13. WP4 done — expenses API (amounts in riyals)
- Helpers: `effectivePolicy(db, {branchId?|cityId?})` → CashBoxPolicy (closings/expense-policy.service.ts; layers DEFAULT ← Setting `cashBoxPolicy` ← City.boxPolicy ← Branch.boxPolicy, a key absent from a layer is inherited, null = no limit). Also exports DEFAULT_CASH_BOX_POLICY, APPROVER_LABELS. `EXPENSE_STATUS_LABELS` in general-expenses.service.ts. ClosingQuery and GeneralExpensesQuery have `cityId?` (WP5 consumes ClosingQuery.cityId).
- GET /expense-items ?box=CASHIER|BRANCH|CITY&kind=TRIP|GENERAL&active=true|false (expenses.view|expenses.manage|city_box.expenses|cash.operate|bookings.create|expense_settings.manage) → {items[{id,name,kind,kindLabel,box,boxLabel,category,categoryLabel,isActive,sortOrder,createdByName,createdAt}], kinds[{key,label}], boxes[{key,label}], categories[{key,label}]}, ordered by sortOrder then name.
- POST /expense-items {name, kind?, box?, category?, isActive?, sortOrder?} / PATCH /expense-items/:id (same fields, all optional) (expense_settings.manage) → the item row. GENERAL + CASHIER refused (PATCH turning a CASHIER item GENERAL moves it to BRANCH unless box is sent). Duplicate name → 409. No delete (isActive:false).
- GET /cash-box-settings ?cityId&branchId (expense_settings.manage, also readable by expenses.view|expenses.manage|city_box.expenses|cash.operate) → {scope:'GLOBAL'|'CITY'|'BRANCH', city{id,name,code}|null, branch{id,name}|null, canEditGlobal, effective{12 keys}, sources{key:'DEFAULT'|'GLOBAL'|'CITY'|'BRANCH'}, layers{global,city,branch} (partial objects), defaults, approvers[{key,label}], cities[{id,name,code}], branches[{id,name,isActive,hasOverride}]}. A city-restricted caller without cityId gets their first city.
- PUT /cash-box-settings {scope, cityId?, branchId?, policy: {…keys}|null} (expense_settings.manage) → same as GET for that scope. GLOBAL (needs every city): sent keys merge into the stored global. CITY/BRANCH: the layer becomes exactly the sent keys (left-out keys inherit; null policy clears). Keys: cashierTripExpensesAllowed, cashierTripRequired, cashierOpenTripsOnly, cashierNoGeneral (booleans); cashierSingleLimit, cashierDailyLimit, cashierInvoiceAbove, branchSpendLimit, branchInvoiceAbove, citySpendLimit, cityInvoiceAbove (number ≥ 0 or null); cashierAboveApprover BRANCH_TREASURER|CITY_MANAGER|OWNER. Unknown keys → 400.
- POST /general-expenses (multipart `invoices`; expenses.manage, or cash.operate for the caller's own cashier box only, or city_box.expenses for the city box only): old body + `itemId?`, `boxLevel?`, `cityId?`, `spentById?`; `category` optional when itemId is given (the item's category wins). Box = item.box ?? boxLevel (CASH only) ?? old behaviour (own cashier box, else main box when managing, else none). Rules: CASHIER → caller's open cashier box today; refused when !cashierTripExpensesAllowed; cashierNoGeneral → TRIP items only and a trip; trip required when cashierTripRequired or item.kind TRIP (TRIP items need a trip at any level); cashierOpenTripsOnly → trip departs today or later, not cancelled, account not closed; above box.spendLimit ?? cashierSingleLimit, or today's net box expenses + amount above box.dailyLimit ?? cashierDailyLimit → PENDING_APPROVAL, approver = cashierAboveApprover. BRANCH → main box (caller must manage the branch); above box.spendLimit ?? branchSpendLimit → PENDING (CITY_MANAGER). CITY → city box via CityBoxService.entry; above box.spendLimit ?? citySpendLimit → PENDING (OWNER); branchId stays null, cityId set. Invoice required at/above cashier/branch/cityInvoiceAbove. Saved with itemId, cityId, boxId, serial (EX, nextCitySerial; only box-paid expenses), status, approver, spentById/Name. Pending moves no money and notifies EXPENSE_PENDING_APPROVAL (toStaff approve_city / approve_owner with cityId; BRANCH_TREASURER also the branch manager). Response: the expense row + `drawer` (box name or null) + `statusLabel` (+ `approverLabel` when pending).
- GET /general-expenses ?from&to&category&branchId('none' = head office)&tripId&cityId&boxId&boxLevel&status&itemId&page (expenses.view|expenses.manage|city_box.view|city_box.expenses; the city ones see city-box rows only) → as before plus `cities[]`, `statuses[]`, `boxLevels[]`, branches gain cityId, summary (APPROVED + not voided only) gains pendingCount/pendingAmount; items gain serial, itemId, itemName, itemKind, cityId, cityName, boxId, boxName, boxLevel, boxLevelLabel, status, statusLabel (معتمد / بانتظار الاعتماد / مرفوض), approver, approverLabel, approvedByName, approvedAt, rejectedByName, rejectedAt, rejectReason, spentById, spentByName, createdById. Scope: branchLimitOf().branchIds, plus city-box rows of limit.cityIds for city-box viewers; head office = branchId null AND cityId null.
- GET /general-expenses/pending ?cityId (expenses.approve_city|expenses.approve_owner|cash.operate) → {total, amount, items[same row shape + canDecide]} oldest first: approve_owner → OWNER; approve_city → CITY_MANAGER + BRANCH_TREASURER in own cities; branch treasurer (managesBranch) → BRANCH_TREASURER of their branches. canDecide is false for one's own expense (except OWNER level).
- POST /general-expenses/:id/approve (same perms) → {success, status:'APPROVED', statusLabel, drawer}. Money moves now: cashier box of the spender / branch main box must be open today (409 Arabic message otherwise); city via entry. Sets approvedBy/At, notifies EXPENSE_DECIDED to creator/spender, reposts a closed trip.
- POST /general-expenses/:id/reject {reason} → {success, status:'REJECTED', statusLabel}; nothing moves; notifies.
- POST /general-expenses/:id/void {reason} (expenses.manage; city_box.expenses for city-box rows) → {success, drawer}. APPROVED: reversed (drawer EXPENSE_REVERSAL as before, or CityBoxEntry EXPENSE_REVERSAL with reversesId + reason). PENDING/REJECTED: only marked void, no money.

## 14. WP5 done — API for pages (amounts in riyals)
- Trips: POST/PUT /trips accept `ownerCityId` (only cities.all may choose; others forced to their branch's city, a different value → 403). Reverse trips, copies, series and convoy buses inherit the source's city; moving a trip moves its way back and re-runs its bookings' dues. GET /trips/admin/all ?cityId; city-restricted users list only trips their cities own; rows include `ownerCity{id,name,code}`.
- Bookings: every create site sets `sellingCityId` (branch.cityId; app/web/marketer → trip.ownerCityId) and `cashierSessionId` (the drawer that took the cash). `recordIntercityDue(tx, bookingId, reason?)` (common/utils/intercity.util.ts) is an idempotent reconciler: writes only signed delta rows (reversesId/reason) toward amount = held money (VAT incl.), commission = seller's PERCENT×amount or PER_SEAT×active seats (≤ amount), due = amount − commission; month = Riyadh creation month, or the current month when that month is already owner-locked for either city. Called after branch sale, additions, rebook (old bookings), refunds (execute / to wallet), trip city change.
- GET /intercity-dues ?cityId&month&status&page&limit (intercity.view|city_closing.view|owner.confirm) → {page,limit,total,totals{amount,commission,due},items[{id,number,month,status,statusLabel,sellingCity{id,name,code,kind},owningCity{…},label «ينبع ← لصالح أملج»,branch{id,name},bookingId,bookingReference,trip{id,tripCode,origin,destination,departureTime},amount,seats,commission,due,reversesId,reason,closingId,createdAt}]}.
- GET /intercity-dues/summary ?month&cityId (+cash.overview, city_box.view) → {month, pairs[{sellingCity,owningCity,label,seats,amount,commission,due}], cities[{city,receivable,payable,net,label «الصافي لصالح X» | «الصافي على X»}]} — the tree's bottom card.
- POST /intercity-dues/sync ?month&cityId (city_closing.approve) → {month, checked, written}.
- GET /city-closings/preview ?cityId&month (city_closing.view|approve; syncs the month first) → {city{id,name,code,kind}, month, lines[{key,label,amount,sign(1|-1|0 info),note?}], sales, tripProfit, tripRevenue, tripCosts, expenses{branch,city,trip,total,counts}, intercity{receivable,payable,net,commissionsEarned,commissionsPaid}, ownerBusRent{amount,trips,payable}, franchise{salesPercent,marketing,setupInstalment,officeRent,total}|null, net, dueToOwner, closing|null}. net = tripProfit + commissionsEarned − commissionsPaid − branch − city expenses − franchise fees (trip expenses and bus rent are inside trip profit, shown as info). dueToOwner: OWNED = net; FRANCHISE = fees + company-bus rent.
- GET /city-closings ?cityId → [closing]; POST /city-closings {cityId, month, note?} (city_closing.approve) → closing; POST /city-closings/:id/owner-approve (owner.confirm) locks the month, dues of the month touching the city → SETTLED + closingId; POST /:id/void {reason} (owner.confirm); POST /:id/adjustments {line, amount(signed), reason} (owner.confirm). closing = {id,number,city,month,figures,sales,expenses,net,dueToOwner,adjustedNet,adjustedDueToOwner,note,status APPROVED|LOCKED|VOIDED,statusLabel,approvedByName,approvedAt,ownerApprovedByName,ownerApprovedAt,voidedAt,voidedByName,voidReason,adjustments[]}.
- `assertCityMonthOpen(db, cityId, date|'YYYY-MM[-DD]')` in closings/period-lock.ts (409 when an owner-approved closing covers it). `dueToOwnerSoFar(db, cityId, month?)` in modules/intercity/city-closing-figures.ts.
- City filters (`?cityId`, validated, → the city's branches; city managers see every branch of their cities): /reports/* (+filters.cities), /dashboard/stats|trend, /payments(+export), /cancellations(+counts), /trip-accounts(+current-profits; by trip ownerCityId), invoices tax report, company invoices, stays, supplier requests, /settlement/monthly, /settlement/performance (period MONTH|QUARTER|YEAR, groupBy branch|city), /settlement/financial-indicators (city users scoped, adds cityIds), /fixed-expenses*, /branch-statement/branches, /cash/activity-report(+options), /closings preview. Settlement adminShare spreads over OWNED cities' branches only; city-box expenses are shared by their city's branches, never the head office. All generalExpense money reads are APPROVED-only.
