import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

/**
 * A day inside an approved comprehensive closing is final: nothing dated in it may be added, changed or voided until that
 * closing is voided. A correction belongs to the next open month instead, as a settling entry.
 */
export async function assertPeriodOpen(db: Db, day: string) {
  const date = new Date(`${day}T00:00:00Z`);
  const closing = await db.accountClosing.findFirst({
    where: { voidedAt: null, kind: 'COMPREHENSIVE', period: { not: 'TRIP' }, fromDate: { lte: date }, toDate: { gte: date } },
    select: { number: true, label: true },
  });
  if (closing) throw new ConflictException(`هذا التاريخ داخل تقفيل معتمد (${closing.label})، سجّل التصحيح في الشهر التالي أو ألغِ اعتماد التقفيل أولًا`);
}

/**
 * The approved closing that covers a trip: its own trip closing, or a comprehensive closing of the period it left in.
 * Its housing is then what the accounts counted, so it can be read but not changed until that closing is voided.
 */
export async function tripClosing(db: Db, tripId: string): Promise<{ label: string } | null> {
  const trip = await db.trip.findUnique({ where: { id: tripId }, select: { departureTime: true } });
  if (!trip) return null;
  // The Riyadh day the trip left on.
  const day = new Date(`${new Date(trip.departureTime.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00Z`);
  return db.accountClosing.findFirst({
    where: {
      voidedAt: null,
      OR: [
        { tripId },
        { kind: 'COMPREHENSIVE', period: { not: 'TRIP' }, fromDate: { lte: day }, toDate: { gte: day } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: { label: true },
  });
}

/**
 * A city's month the owner approved in its closing («تصفية المدن») is locked: no transfer, city-box entry or expense dated
 * in it may be added, received or voided until that closing is voided. day: a Date, or a YYYY-MM-DD / YYYY-MM string.
 * A null city (head office records) is never locked by a city closing.
 */
export async function assertCityMonthOpen(db: Db, cityId: string | null | undefined, day: Date | string = new Date()) {
  if (!cityId) return;
  const month = typeof day === 'string' ? day.slice(0, 7) : new Date(day.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 7);
  const closing = await db.cityClosing.findFirst({
    where: { cityId, month, voidedAt: null, ownerApprovedAt: { not: null } },
    select: { number: true, city: { select: { name: true } } },
  });
  if (closing) throw new ConflictException(`شهر ${month} مُقفل بتصفية ${closing.city.name} المعتمدة من المالك (رقم ${closing.number})، سجّل التصحيح في الشهر التالي`);
}
