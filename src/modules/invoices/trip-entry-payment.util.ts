import { BadRequestException } from '@nestjs/common';
import { AccountParty, EntrySettlement, Prisma } from '@prisma/client';
import { MoneyCollectionMethod } from '../../common/utils/payment.util';

export const ENTRY_METHOD_LABELS: Record<string, string> = { CASH: 'نقدي', NETWORK: 'شبكة', TRANSFER: 'تحويل' };

/**
 * How a new trip expense was paid. Money that left the company, whoever it was paid to (the office's own, a hotel, a bus
 * company) and whether paid now or ahead, has to say how; a line left for the month's end says it when it is paid.
 */
export function entryMethodOf(line: { income: boolean; settlement: EntrySettlement; method?: MoneyCollectionMethod }): MoneyCollectionMethod | null {
  if (line.income || line.settlement === 'DUE_MONTH_END') return null;
  if (!line.method) throw new BadRequestException('اختر طريقة الدفع: نقدي (يُخصم من صندوقك) أو شبكة أو تحويل');
  return line.method;
}

/** What names the trip and the party of an expense in a box's movements. */
export const ENTRY_BOX_INCLUDE = {
  trip: {
    select: {
      tripCode: true,
      bus: { select: { office: { select: { name: true } } } },
      hotelBookings: { where: { status: 'CONFIRMED' as const }, select: { hotel: { select: { name: true } } }, orderBy: { checkIn: 'asc' as const } },
    },
  },
} satisfies Prisma.TripAccountEntryInclude;

/**
 * Whom an expense was paid to: the name written on it, else for a hotel or bus company line the trip's own. A trip with
 * several hotels follows the hotel statement: the first stay's, unless the line names another.
 */
export function entryPartyName(line: {
  chargedTo: AccountParty;
  supplierName: string | null;
  trip: { bus: { office: { name: string } | null } | null; hotelBookings: { hotel: { name: string } }[] };
}): string | null {
  const named = line.supplierName?.trim();
  if (named) return named;
  if (line.chargedTo === 'BUS_COMPANY') return line.trip.bus?.office?.name ?? 'شركة الباصات';
  if (line.chargedTo === 'HOTEL') return line.trip.hotelBookings[0]?.hotel.name ?? 'الفندق';
  return null;
}
