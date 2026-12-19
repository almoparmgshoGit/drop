import { Prisma } from '@prisma/client';
import { halalas } from '../../common/utils/payment.util';

/** Hotel rooms asked for with a bus charter (حجز باصات): their labels and money, shared by the charter, hotel and report code. */

export const ROOM_TYPE_LABELS = { PRIVATE: 'غرفة خاصة', SHARED: 'غرفة مشتركة' } as const;

/** What one unit of a room line is: a room, or a bed when the hotel bills by the bed. */
export const roomUnitLabel = (rateUnit: string, type: string) =>
  rateUnit === 'BED' ? (type === 'PRIVATE' ? 'سرير في غرفة خاصة' : 'سرير في غرفة مشتركة') : ROOM_TYPE_LABELS[type as keyof typeof ROOM_TYPE_LABELS];

/** A room line's cost and sale over its nights, in halalas. */
export const roomLineCost = (row: { quantity: number; nights: number; unitCost: Prisma.Decimal | number }) => halalas(row.unitCost) * row.quantity * row.nights;
export const roomLineSale = (row: { quantity: number; nights: number; unitSale: Prisma.Decimal | number }) => halalas(row.unitSale) * row.quantity * row.nights;

/** The hotel's price per unit and night for a room type, as its statement bills a stay. */
export const hotelRate = (hotel: { nightlyRate: Prisma.Decimal; privateNightlyRate: Prisma.Decimal | null }, type: 'SHARED' | 'PRIVATE') =>
  Number(type === 'PRIVATE' ? (hotel.privateNightlyRate ?? hotel.nightlyRate) : hotel.nightlyRate);
