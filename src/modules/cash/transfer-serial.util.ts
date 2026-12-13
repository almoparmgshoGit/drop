import { NotFoundException } from '@nestjs/common';
import { CashTransferKind, Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

/** The serial kinds a city gives out, from one counter per city (City.transferSeq). */
export type SerialKind = 'TR' | 'FN' | 'BK' | 'EX';

/** The branch part of a serial when a city box (not a branch) issues it. */
export const CITY_SERIAL_PART = 'CTY';

/** How older transfers without a serial are shown (the same as remittanceCode in closings/remittances.service). */
export const legacyTransferCode = (number: number) => `TR-${String(number).padStart(4, '0')}`;

/** The serial kind of a transfer: bank deposits BK, fundings FN, every other transfer TR. */
export const serialKindOf = (kind: CashTransferKind): SerialKind => (kind === 'CITY_TO_BRANCH' ? 'FN' : kind === 'BRANCH_TO_BANK' || kind === 'CITY_TO_BANK' ? 'BK' : 'TR');

/**
 * A branch's part in serials: its code, else B<n> where n is its place among all branches by creation (stable, since
 * branches are never deleted while they hold money). The admin sets real codes from the branch form.
 */
export async function branchSerialPart(db: Db, branch: { id: string; code: string | null; createdAt: Date }) {
  if (branch.code) return branch.code;
  const before = await db.branch.count({ where: { OR: [{ createdAt: { lt: branch.createdAt } }, { createdAt: branch.createdAt, id: { lt: branch.id } }] } });
  return `B${before + 1}`;
}

/**
 * Gives out the next serial of a city, e.g. YNB-ARB-TR-000123 or YNB-CTY-FN-000012. Call it inside the transaction that
 * writes the row: the UPDATE takes the City row lock, so two serials can never be the same, and a rolled-back transaction
 * gives its number back. Pass the branch that issues it, or null when the city box issues it (CTY).
 */
export async function nextCitySerial(db: Db, cityId: string, kind: SerialKind, branch: { id: string; code: string | null; createdAt: Date } | null) {
  const rows = await db.$queryRaw<{ transferSeq: number; code: string }[]>`
    UPDATE "City" SET "transferSeq" = "transferSeq" + 1 WHERE "id" = ${cityId} RETURNING "transferSeq", "code"`;
  if (!rows.length) throw new NotFoundException('المدينة غير موجودة');
  const part = branch ? await branchSerialPart(db, branch) : CITY_SERIAL_PART;
  return `${rows[0].code}-${part}-${kind}-${String(rows[0].transferSeq).padStart(6, '0')}`;
}
