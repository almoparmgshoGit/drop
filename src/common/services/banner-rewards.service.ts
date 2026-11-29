import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { HomeBanner, Prisma } from '@prisma/client';
import { aggregateAudience, AudienceFilters, audienceWhere } from '../../modules/messaging/audience.util';
import { includesHousing } from '../utils/booking-types.util';
import { LoyaltyService } from './loyalty.service';
import { formatSar, NotificationsService } from './notifications.service';
import { WalletService } from './wallet.service';

type Db = Prisma.TransactionClient;

/** The trips a booking is for, as the quote loaded them. */
export interface BannerBookingTrip {
  id: string;
  packageId: string | null;
  bookingType: string;
}

/** What the banner gives this booking, in halalas (points as points). `worth` is what it is worth to the customer, to weigh it against a coupon. */
export interface BannerValue {
  discount: number;
  points: number;
  credit: number;
  worth: number;
}

const LIVE = { not: 'CANCELLED' } as const;
const CLAWBACK_PREFIX = 'سحب رصيد ترويجي';

/**
 * The rules of home banners' rewards, shared by the quote, the booking's payment and its cancellation: a booking started
 * from a banner earns its reward only within the banner's window, for the customers it targets, on what it advertises,
 * up to its limits.
 */
@Injectable()
export class BannerRewardsService {
  private readonly logger = new Logger(BannerRewardsService.name);

  constructor(
    private loyalty: LoyaltyService,
    private wallet: WalletService,
    private notifications: NotificationsService,
  ) {}

  /** Whether a running banner is shown to this customer and may still reward them; the reason when it may not. */
  async eligibility(db: Db, userId: string, banner: HomeBanner, now = new Date()): Promise<string | null> {
    if (!banner.isActive || banner.startsAt > now || banner.endsAt < now) return 'انتهى وقت هذا العرض';
    if (banner.maxUses !== null && banner.usedCount >= banner.maxUses) return 'نفدت مرات هذا العرض';
    if (banner.perUserLimit !== null && banner.rewardType !== 'NONE') {
      const used = await this.usedBy(db, userId, banner.id);
      if (used >= banner.perUserLimit) return 'استفدت من هذا العرض من قبل';
    }
    if (!(await this.inAudience(db, userId, banner.filters as AudienceFilters, now))) return 'هذا العرض غير متاح لحسابك';
    return null;
  }

  /** Rewarded bookings (one per booking group) this customer has from the banner. */
  async usedBy(db: Db, userId: string, bannerId: string) {
    const groups = await db.booking.findMany({ where: { userId, bannerId, status: LIVE }, distinct: ['groupReference'], select: { id: true } });
    return groups.length;
  }

  /** The same audience rule as a marketing campaign, for one customer; no filters is everyone. */
  async inAudience(db: Db, userId: string, filters: AudienceFilters | null, now = new Date()) {
    if (!filters || Object.keys(filters).length === 0) return true;
    const where = audienceWhere(filters, false, now, await aggregateAudience(db, filters, now));
    return (await db.user.count({ where: { AND: [{ id: userId }, where] } })) > 0;
  }

  /** Whether the booking is for what the banner advertises. */
  matchesTarget(banner: HomeBanner, booking: { trips: BannerBookingTrip[]; customPackageId?: string | null; transportOnly?: boolean }) {
    const packageIds = new Set(banner.packageIds);
    switch (banner.target) {
      case 'TRIP':
        return !!banner.tripId && booking.trips.some((trip) => trip.id === banner.tripId);
      case 'PACKAGE':
      case 'PACKAGES':
        return booking.trips.some((trip) => !!trip.packageId && packageIds.has(trip.packageId)) || (!!booking.customPackageId && packageIds.has(booking.customPackageId));
      case 'INCLUSIVE_TRIPS':
        // A trip whose price includes its own stay, booked with it.
        return !booking.transportOnly && !booking.customPackageId && booking.trips.some((trip) => !trip.packageId && includesHousing(trip.bookingType));
      default:
        return false;
    }
  }

  /**
   * The banner's reward on a booking of this subtotal (halalas). A discount comes off the whole booking; points and
   * promotional credit are worth their redemption value, so the better of a banner and a coupon can be chosen.
   */
  value(banner: HomeBanner, subtotal: number, program: { redeemPoints: number; redeemValue: number }): BannerValue {
    const amount = Number(banner.rewardValue);
    switch (banner.rewardType) {
      case 'PERCENT': {
        const discount = Math.min(subtotal, Math.round((subtotal * amount) / 100));
        return { discount, points: 0, credit: 0, worth: discount };
      }
      case 'FIXED': {
        const discount = Math.min(subtotal, Math.round(amount * 100));
        return { discount, points: 0, credit: 0, worth: discount };
      }
      case 'POINTS': {
        const points = Math.round(amount);
        const worth = program.redeemPoints > 0 ? Math.round((points / program.redeemPoints) * Number(program.redeemValue) * 100) : 0;
        return { discount: 0, points, credit: 0, worth };
      }
      case 'PROMO_CREDIT': {
        const credit = Math.round(amount * 100);
        return { discount: 0, points: 0, credit, worth: credit };
      }
      default:
        return { discount: 0, points: 0, credit: 0, worth: 0 };
    }
  }

  /**
   * Runs in the booking's transaction once it is paid: counts the use against the banner's limit, then gives the points
   * or the promotional credit. Keyed on the booking group, so a repeat gives nothing twice.
   */
  async grant(tx: Db, banner: HomeBanner, booking: { id: string; userId: string; bookingReference: string; groupReference: string | null }, value: BannerValue) {
    const counted = await tx.homeBanner.updateMany({
      where: { id: banner.id, ...(banner.maxUses !== null && { usedCount: { lt: banner.maxUses } }) },
      data: { usedCount: { increment: 1 } },
    });
    if (counted.count === 0) throw new ConflictException('نفدت مرات هذا العرض، أعد مراجعة السعر');
    const key = `banner:${booking.groupReference ?? booking.id}`;
    const label = `عرض «${banner.title}»`;
    if (value.points > 0) {
      const exists = await tx.loyaltyTransaction.findUnique({ where: { uniqueKey: key }, select: { id: true } });
      if (!exists) {
        const granted = await this.loyalty.grant(tx, { userId: booking.userId, points: value.points, type: 'BONUS', description: `${label} — الحجز ${booking.bookingReference}`, bookingId: booking.id, uniqueKey: key });
        await this.notifications.toUser(tx, 'POINTS_BONUS', booking.userId, { bonusName: label, points: value.points, pointsBalance: granted.balanceAfter });
      }
    }
    if (value.credit > 0) {
      const amount = value.credit / 100;
      const expiresAt = banner.creditValidDays ? new Date(Date.now() + banner.creditValidDays * 24 * 3_600_000) : undefined;
      const walletBalance = await this.wallet.apply(tx, {
        userId: booking.userId,
        amount,
        type: 'PROMO_CREDIT',
        description: `رصيد ترويجي: ${label} — الحجز ${booking.bookingReference}`,
        bookingId: booking.id,
        expiresAt,
      });
      await this.notifications.toUser(tx, 'WALLET_CREDITED', booking.userId, { amount: formatSar(amount), walletBalance: formatSar(walletBalance) });
    }
  }

  /**
   * Runs in a cancellation's transaction: once no booking of the group is left, the banner's use is given back and its
   * points or credit taken back, as much as the customer still holds.
   */
  async reverse(tx: Db, booking: { id: string; userId: string; bookingReference: string; bannerId: string | null; groupReference: string | null }) {
    if (!booking.bannerId) return;
    const group = booking.groupReference ?? booking.id;
    const siblings = await tx.booking.findMany({
      where: booking.groupReference ? { groupReference: booking.groupReference } : { id: booking.id },
      select: { id: true, status: true },
    });
    if (siblings.some((row) => row.id !== booking.id && row.status !== 'CANCELLED')) return;
    const ids = siblings.map((row) => row.id);

    const banner = await tx.homeBanner.findUnique({ where: { id: booking.bannerId } });
    if (banner) await tx.homeBanner.updateMany({ where: { id: banner.id, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });

    const earned = await tx.loyaltyTransaction.findUnique({ where: { uniqueKey: `banner:${group}` }, select: { points: true } });
    const backKey = `unbanner:${group}`;
    if (earned && earned.points > 0 && !(await tx.loyaltyTransaction.findUnique({ where: { uniqueKey: backKey }, select: { id: true } }))) {
      const user = await tx.user.findUniqueOrThrow({ where: { id: booking.userId }, select: { loyaltyPoints: true } });
      const points = Math.min(earned.points, user.loyaltyPoints);
      if (points < earned.points) this.logger.warn(`Banner points of ${group}: ${earned.points - points} already spent, not withdrawn`);
      if (points > 0) {
        await this.loyalty.spend(tx, { userId: booking.userId, points, type: 'REFUNDED', description: `سحب نقاط عرض بعد إلغاء الحجز ${booking.bookingReference}`, bookingId: booking.id, uniqueKey: backKey });
      }
    }

    const credited = await tx.walletTransaction.findFirst({ where: { bookingId: { in: ids }, type: 'PROMO_CREDIT', amount: { gt: 0 } }, select: { id: true, amount: true, bookingId: true } });
    if (credited) {
      const taken = await tx.walletTransaction.findFirst({ where: { bookingId: credited.bookingId, type: 'ADMIN_ADJUSTMENT', description: { startsWith: CLAWBACK_PREFIX } }, select: { id: true } });
      if (!taken) {
        const user = await tx.user.findUniqueOrThrow({ where: { id: booking.userId }, select: { walletBalance: true, walletTransportBalance: true } });
        const held = Math.min(Number(user.walletBalance), Number(user.walletTransportBalance));
        const amount = Math.round(Math.min(Number(credited.amount), held) * 100) / 100;
        if (amount < Number(credited.amount)) this.logger.warn(`Banner credit of ${group}: part already spent, not withdrawn`);
        if (amount > 0) {
          await this.wallet.apply(tx, {
            userId: booking.userId,
            amount: -amount,
            type: 'ADMIN_ADJUSTMENT',
            description: `${CLAWBACK_PREFIX} لعرض بعد إلغاء الحجز ${booking.bookingReference}`,
            bookingId: credited.bookingId ?? undefined,
            transportAmount: amount,
          });
        }
      }
    }
  }
}
