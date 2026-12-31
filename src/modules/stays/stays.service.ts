import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CollectionMethod, Prisma, StayBookingStatus } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { WalletService } from '../../common/services/wallet.service';
import { HoldLedgerService } from '../../common/services/hold-ledger.service';
import { splitHeldRefund } from '../../common/utils/booking-carry.util';
import { percentRefund } from '../../common/utils/money-split.util';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { hotelHousingTerms, housingCharge, isRoomSellable, privateRoomsNeeded } from '../../common/utils/housing-price.util';
import { applicableRule, CancellationRule, daysUntil, parseCancellationRules } from '../../common/utils/cancellation-policy.util';
import { hotelRatingSummaries, NO_RATINGS } from '../../common/utils/hotel-ratings.util';
import { GALLERY_SELECT } from '../../common/utils/gallery.util';
import { SERVICE_SELECT } from '../../common/utils/services.util';
import { birthDateOf, birthDay } from '../../common/utils/identity.util';
import { RIYADH_OFFSET_MS, riyadhDate } from '../../common/utils/time.util';
import { randomCode, toHalalas, toSar } from '../bookings/bookings.service';
import { earlyCheckInRateOf } from '../../common/utils/payment.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { RoomCardsService } from '../room-cards/room-cards.module';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { WhatsAppError, WhatsAppService } from '../../common/services/whatsapp.service';
import { amountInWords, zatcaQr } from '../../common/utils/invoice.util';
import { branchLimitOf, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { BranchBookingsService } from '../branches/branch-bookings.service';
import { CashActor, CashService } from '../cash/cash.service';
import { MAX_STAY_NIGHTS } from './stays.dto';
import { assertMarketerMayBook, sellingMarketer } from '../marketers/marketer-booking.util';
import { assertMarketerUnderCap } from '../marketers/marketer-custody.util';
import { AdminCancelStayDto, AdminStaysQuery, BranchStayQuoteDto, CollectStayDto, CreateBranchStayDto, CreateStayDto, RateStayDto, StayHotelsQuery, StayPaymentDto, StayQuoteDto } from './stays.dto';

const DEFAULT_VAT_RATE = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const REVIEWS_SHOWN = 20;
const DEFAULT_PAGE_SIZE = 25;

/** What prices a hotel for a stay of its own, the same fields a transport booking's chosen hotel is priced from. */
const HOTEL_PRICE_SELECT = {
  id: true,
  name: true,
  city: true,
  address: true,
  stars: true,
  haramDistanceM: true,
  isActive: true,
  offersSharedRoom: true,
  offersPrivateRoom: true,
  bedPrice: true,
  privateRoomPrice: true,
  privateRoomCapacity: true,
  privateRoomPriceBasis: true,
  housingPricePeriod: true,
} satisfies Prisma.HotelSelect;

type PricedHotel = Prisma.HotelGetPayload<{ select: typeof HOTEL_PRICE_SELECT }>;

const STAY_INCLUDE = {
  hotel: { select: { id: true, name: true, city: true, address: true, stars: true, haramDistanceM: true, images: { ...GALLERY_SELECT, take: 1 } } },
  rating: { select: { rating: true, comment: true } },
  branch: { select: { id: true, name: true } },
  collections: { orderBy: { createdAt: 'asc' as const }, select: { id: true, method: true, amount: true, reference: true, createdByName: true, createdAt: true } },
  // «معلّق للعميل»: what a cancellation still owes back.
  customerHolds: { select: { remaining: true } },
} satisfies Prisma.StayBookingInclude;

const ADMIN_STAY_INCLUDE = {
  ...STAY_INCLUDE,
  user: { select: { id: true, name: true, phone: true } },
} satisfies Prisma.StayBookingInclude;

type StayRow = Prisma.StayBookingGetPayload<{ include: typeof STAY_INCLUDE }>;

type CancellationTerms = { mode: 'TRIP' | 'CUSTOM'; text: string; rules: CancellationRule[] };


const money = (value: Prisma.Decimal | null) => (value === null ? null : Number(value));
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
/** A calendar day as stored in a DATE column: midnight UTC of that day. */
const dateOnly = (day: string) => new Date(`${day}T00:00:00Z`);
const todayDate = () => dateOnly(riyadhDate(new Date()));
/** The moment a check-in day starts in Riyadh, which notice for a cancellation is counted to. */
const checkInStarts = (checkIn: Date) => new Date(checkIn.getTime() - RIYADH_OFFSET_MS);
const PAYMENT_METHOD: Record<CollectionMethod, string> = { CASH: 'cash', NETWORK: 'network', TRANSFER: 'transfer', SALARY_DEDUCTION: 'salary_deduction', ONLINE: 'online' };
const firstName = (name: string | null) => (name ?? '').trim().split(/\s+/)[0] || 'عميل';

@Injectable()
export class StaysService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private wallet: WalletService,
    private holdLedger: HoldLedgerService,
    private notifications: NotificationsService,
    private appSettings: AppSettingsService,
    private cash: CashService,
    private branchBookings: BranchBookingsService,
    private ledger: InvoiceLedgerService,
    private whatsapp: WhatsAppService,
    private roomCards: RoomCardsService,
  ) {}

  // ---------------------------------------------------------------- pricing

  /** A stay (سكن فقط) is always a private room: a hotel sells stays when it offers private rooms and has their customer price. */
  private sellsStays(hotel: PricedHotel) {
    return hotel.offersPrivateRoom && isRoomSellable(hotelHousingTerms(hotel), 'PRIVATE');
  }

  /** Halalas for the whole stay, VAT included as on trip bookings: the room's price for each night, for as many rooms as the guests need. */
  private priceStay(hotel: PricedHotel, guests: number, nights: number) {
    if (!this.sellsStays(hotel)) return null;
    const terms = hotelHousingTerms(hotel);
    const rooms = privateRoomsNeeded(terms.privateRoomCapacity, guests);
    return { rooms, amount: housingCharge(terms, 'PRIVATE', guests, nights, rooms) };
  }

  /** The lowest price the hotel lists: one private room for one night. */
  private startingPrice(hotel: PricedHotel) {
    return this.sellsStays(hotel) ? Number(hotel.privateRoomPrice) : null;
  }

  private async vatRate(db: Prisma.TransactionClient) {
    const setting = await db.setting.findUnique({ where: { key: 'vatRate' } });
    return setting ? Number(setting.value) : DEFAULT_VAT_RATE;
  }

  /** The stay's own policy, or the trips' one when the settings say to follow it. */
  private async cancellationTerms(db: Prisma.TransactionClient = this.prisma): Promise<CancellationTerms> {
    const keys = ['stayCancellationMode', 'stayCancellationPolicy', 'stayCancellationRules', 'cancellationPolicy', 'cancellationRules'];
    const rows = await db.setting.findMany({ where: { key: { in: keys } } });
    const value = (key: string) => rows.find((row) => row.key === key)?.value ?? '';
    const custom = value('stayCancellationMode') === 'CUSTOM';
    return {
      mode: custom ? 'CUSTOM' : 'TRIP',
      text: custom ? value('stayCancellationPolicy') : value('cancellationPolicy'),
      rules: parseCancellationRules(custom ? value('stayCancellationRules') : value('cancellationRules')),
    };
  }

  private parseCheckIn(day: string) {
    const checkIn = dateOnly(day);
    if (Number.isNaN(checkIn.getTime()) || dayOf(checkIn) !== day) throw new BadRequestException('تاريخ الدخول غير صحيح');
    if (day < riyadhDate(new Date())) throw new BadRequestException('تاريخ الدخول مضى، اختر تاريخًا من اليوم فصاعدًا');
    return checkIn;
  }

  // ---------------------------------------------------------------- public catalogue

  private activeHotels(where: Prisma.HotelWhereInput = {}) {
    return this.prisma.hotel.findMany({
      where: { isActive: true, ...where },
      orderBy: { name: 'asc' },
      select: { ...HOTEL_PRICE_SELECT, images: { ...GALLERY_SELECT, take: 1 } },
    });
  }

  async cities() {
    const hotels = (await this.activeHotels()).filter((hotel) => this.sellsStays(hotel));
    const byCity = new Map<string, { city: string; hotelsCount: number; minPrice: number | null }>();
    for (const hotel of hotels) {
      const city = hotel.city.trim();
      const entry = byCity.get(city) ?? { city, hotelsCount: 0, minPrice: null };
      const price = this.startingPrice(hotel);
      entry.hotelsCount += 1;
      if (price !== null) entry.minPrice = entry.minPrice === null ? price : Math.min(entry.minPrice, price);
      byCity.set(city, entry);
    }
    return [...byCity.values()].sort((a, b) => b.hotelsCount - a.hotelsCount || a.city.localeCompare(b.city, 'ar'));
  }

  async hotels(query: StayHotelsQuery) {
    const city = query.city?.trim();
    const hotels = (await this.activeHotels()).filter((hotel) => (!city || hotel.city.trim() === city) && this.sellsStays(hotel));
    const ratings = await hotelRatingSummaries(this.prisma, hotels.map((hotel) => hotel.id));
    const nights = query.nights ?? 1;
    const guests = query.guests ?? 1;
    const totalOf = (hotel: PricedHotel) => {
      const priced = this.priceStay(hotel, guests, nights);
      return priced ? toSar(priced.amount) : null;
    };
    return hotels
      .map((hotel) => ({
        id: hotel.id,
        name: hotel.name,
        city: hotel.city,
        address: hotel.address,
        stars: hotel.stars,
        haramDistanceM: hotel.haramDistanceM,
        coverImage: hotel.images[0]?.url ?? null,
        rating: ratings.get(hotel.id) ?? NO_RATINGS,
        // Stays sell private rooms only, so a shared bed is never offered here.
        offersSharedRoom: false,
        offersPrivateRoom: true,
        bedPrice: null,
        privateRoomPrice: money(hotel.privateRoomPrice),
        privateRoomCapacity: hotel.privateRoomCapacity,
        housingPricePeriod: hotel.housingPricePeriod,
        total: totalOf(hotel),
      }))
      .sort((a, b) => (a.total === null ? 1 : 0) - (b.total === null ? 1 : 0) || (a.total ?? 0) - (b.total ?? 0));
  }

  async hotelDetail(id: string) {
    const hotel = await this.prisma.hotel.findFirst({
      where: { id, isActive: true },
      select: { ...HOTEL_PRICE_SELECT, description: true, images: GALLERY_SELECT, services: SERVICE_SELECT },
    });
    if (!hotel) throw new NotFoundException('الفندق غير موجود');
    const [groups, reviews] = await Promise.all([
      this.prisma.hotelRating.groupBy({ by: ['rating'], where: { hotelId: id }, _count: { _all: true } }),
      this.prisma.hotelRating.findMany({
        where: { hotelId: id, isHidden: false, comment: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: REVIEWS_SHOWN,
        select: { id: true, rating: true, comment: true, createdAt: true, user: { select: { name: true } } },
      }),
    ]);
    const breakdown: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let count = 0;
    let sum = 0;
    for (const group of groups) {
      breakdown[group.rating] = group._count._all;
      count += group._count._all;
      sum += group.rating * group._count._all;
    }
    return {
      id: hotel.id,
      name: hotel.name,
      city: hotel.city,
      address: hotel.address,
      description: hotel.description,
      stars: hotel.stars,
      haramDistanceM: hotel.haramDistanceM,
      images: hotel.images.map((image) => image.url),
      services: hotel.services.map((row) => row.service),
      rating: { average: count ? Math.round((sum / count) * 10) / 10 : null, count, breakdown },
      reviews: reviews.map((review) => ({
        id: review.id,
        rating: review.rating,
        comment: review.comment,
        customerName: firstName(review.user.name),
        createdAt: review.createdAt,
      })),
      offersSharedRoom: false,
      offersPrivateRoom: this.sellsStays(hotel),
      bedPrice: null,
      privateRoomPrice: money(hotel.privateRoomPrice),
      privateRoomCapacity: hotel.privateRoomCapacity,
      // A private room is priced by the night here, whatever the hotel's bed period.
      housingPricePeriod: 'PER_NIGHT' as const,
      privateRoomPriceBasis: hotel.privateRoomPriceBasis,
    };
  }

  // ---------------------------------------------------------------- quote and booking

  /** The only place a stay is priced: the app shows this and never sends amounts. */
  private async computeQuote(db: Prisma.TransactionClient, userId: string, dto: StayQuoteDto, useWallet = !!dto.useWallet) {
    const checkIn = this.parseCheckIn(dto.checkIn);
    const checkOut = new Date(checkIn.getTime() + dto.nights * DAY_MS);
    const hotel = await db.hotel.findUnique({ where: { id: dto.hotelId }, select: HOTEL_PRICE_SELECT });
    if (!hotel?.isActive) throw new BadRequestException('الفندق غير موجود أو موقوف');
    const priced = this.priceStay(hotel, dto.guests, dto.nights);
    if (!priced) throw new BadRequestException(`لا توجد غرف خاصة بسعر للعملاء في ${hotel.name}`);

    const user = await db.user.findUnique({ where: { id: userId }, select: { walletBalance: true, walletTransportBalance: true } });
    if (!user) throw new NotFoundException('الحساب غير موجود');
    // Compensations, promotional credit and points pay for transport only; a stay is paid from the ordinary balance.
    const balance = toHalalas(user.walletBalance);
    const ordinary = Math.max(0, balance - Math.min(balance, toHalalas(user.walletTransportBalance)));

    const total = priced.amount;
    const vatRate = await this.vatRate(db);
    // Prices include VAT, as on trip bookings: this is the part of the total that is tax.
    const vat = Math.round((total * vatRate) / (100 + vatRate));
    const walletAmount = useWallet ? Math.min(ordinary, total) : 0;
    const cancellation = await this.cancellationTerms(db);

    return {
      hotel,
      checkIn,
      checkOut,
      rooms: priced.rooms,
      total,
      vat,
      walletAmount,
      amountDue: total - walletAmount,
      publicQuote: {
        hotelId: hotel.id,
        checkIn: dayOf(checkIn),
        checkOut: dayOf(checkOut),
        nights: dto.nights,
        roomChoice: 'PRIVATE' as const,
        guests: dto.guests,
        rooms: priced.rooms,
        subtotal: toSar(total),
        vatRate,
        vatAmount: toSar(vat),
        total: toSar(total),
        walletAvailable: toSar(ordinary),
        walletAmount: toSar(walletAmount),
        amountDue: toSar(total - walletAmount),
        cancellation: { text: cancellation.text, rules: cancellation.rules },
      },
    };
  }

  async quote(userId: string, dto: StayQuoteDto) {
    return (await this.computeQuote(this.prisma, userId, dto)).publicQuote;
  }

  private async findByKey(userId: string, idempotencyKey: string) {
    const existing = await this.prisma.stayBooking.findUnique({ where: { idempotencyKey: `${userId}:${idempotencyKey}` }, include: STAY_INCLUDE });
    return existing ? this.toItem(existing) : null;
  }

  async create(userId: string, dto: CreateStayDto, idempotencyKey?: string) {
    if (idempotencyKey) {
      const existing = await this.findByKey(userId, idempotencyKey);
      if (existing) return existing;
    }
    await this.appSettings.assertBookingsOpen();
    const guestNames = dto.guestNames?.map((name) => name.trim()).filter(Boolean);
    if (guestNames && guestNames.length > dto.guests) throw new BadRequestException('أسماء النزلاء أكثر من عددهم');

    try {
      const id = await this.prisma.$transaction(async (tx) => {
        // One stay per customer at a time, so two taps cannot both spend the same wallet balance.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stay:${userId}`}))`;
        const quote = await this.computeQuote(tx, userId, dto, !!dto.useWallet || dto.paymentMethod === 'wallet');
        if (dto.paymentMethod === 'wallet' && quote.amountDue > 0) throw new BadRequestException('الرصيد الأساسي في المحفظة لا يكفي لهذا الحجز');
        // Until the gateway ships, anything left to pay can only go through in explicit simulated mode.
        const simulated = this.config.get('PAYMENT_MODE') === 'simulated';
        if (quote.amountDue > 0 && !simulated) throw new ServiceUnavailableException('الدفع الإلكتروني غير متاح حاليًا');

        const reference = `ST-${randomCode(8)}`;
        const paidOnline = quote.amountDue > 0;
        const stay = await tx.stayBooking.create({
          data: {
            reference,
            userId,
            hotelId: quote.hotel.id,
            city: quote.hotel.city.trim(),
            checkIn: quote.checkIn,
            checkOut: quote.checkOut,
            nights: dto.nights,
            roomChoice: 'PRIVATE',
            guests: dto.guests,
            rooms: quote.rooms,
            ...(guestNames?.length && { guestNames }),
            notes: dto.notes || null,
            subtotal: toSar(quote.total),
            vatAmount: toSar(quote.vat),
            walletAmount: toSar(quote.walletAmount),
            totalPrice: toSar(quote.total),
            paidOnline: toSar(quote.amountDue),
            paymentMethod: paidOnline ? dto.paymentMethod : 'wallet',
            paymentStatus: paidOnline ? 'SIMULATED' : 'COMPLETED',
            idempotencyKey: idempotencyKey ? `${userId}:${idempotencyKey}` : undefined,
          },
        });
        if (quote.walletAmount > 0) {
          await this.wallet.apply(tx, {
            userId,
            amount: -toSar(quote.walletAmount),
            // Housing is never paid from transport-only credit.
            transportAmount: 0,
            type: 'DEBIT_SPENT',
            description: `حجز سكن ${quote.hotel.name} رقم ${reference}`,
          });
        }
        await this.notifications.toUser(tx, 'STAY_CONFIRMED', userId, {
          bookingReference: reference,
          hotelName: quote.hotel.name,
          checkInDate: dayOf(quote.checkIn),
          nights: dto.nights,
          totalPrice: formatSar(toSar(quote.total)),
        });
        return stay.id;
      }, TX_OPTIONS);
      return this.toItem(await this.prisma.stayBooking.findUniqueOrThrow({ where: { id }, include: STAY_INCLUDE }));
    } catch (err) {
      // A concurrent retry with the same key won the race; hand back its result instead of an error.
      if (idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await this.findByKey(userId, idempotencyKey);
        if (existing) return existing;
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- reading a stay

  /** CONFIRMED is shown as COMPLETED once check-out day has come; the row keeps CONFIRMED. */
  private effectiveStatus(stay: { status: StayBookingStatus; checkOut: Date }): StayBookingStatus {
    return stay.status === 'CONFIRMED' && stay.checkOut <= todayDate() ? 'COMPLETED' : stay.status;
  }

  /** Halalas paid so far: the wallet and online at booking, then whatever a branch took. */
  private paidOf(stay: Pick<StayRow, 'walletAmount' | 'paidOnline' | 'collections'>) {
    return toHalalas(stay.walletAmount) + toHalalas(stay.paidOnline) + stay.collections.reduce((sum, row) => sum + toHalalas(row.amount), 0);
  }

  private toItem(stay: StayRow) {
    const today = todayDate();
    const paid = this.paidOf(stay);
    return {
      id: stay.id,
      reference: stay.reference,
      status: this.effectiveStatus(stay),
      source: stay.source,
      branch: stay.branch,
      createdByName: stay.createdByName,
      paid: toSar(paid),
      remaining: toSar(Math.max(0, toHalalas(stay.totalPrice) - paid)),
      collections: stay.collections.map((row) => ({ ...row, amount: Number(row.amount) })),
      guestList: (stay.guestList as { fullName: string; idNumber?: string | null; phone?: string | null; gender?: string | null; nationality?: string | null; birthDate?: string | null }[] | null) ?? [],
      hotel: {
        id: stay.hotel.id,
        name: stay.hotel.name,
        city: stay.hotel.city,
        address: stay.hotel.address,
        coverImage: stay.hotel.images[0]?.url ?? null,
        stars: stay.hotel.stars,
        haramDistanceM: stay.hotel.haramDistanceM,
      },
      checkIn: dayOf(stay.checkIn),
      checkOut: dayOf(stay.checkOut),
      nights: stay.nights,
      roomChoice: stay.roomChoice,
      guests: stay.guests,
      rooms: stay.rooms,
      guestNames: (stay.guestNames as string[] | null) ?? [],
      notes: stay.notes,
      subtotal: Number(stay.subtotal),
      vatAmount: Number(stay.vatAmount),
      walletAmount: Number(stay.walletAmount),
      totalPrice: Number(stay.totalPrice),
      paidOnline: Number(stay.paidOnline),
      paymentMethod: stay.paymentMethod,
      paymentStatus: stay.paymentStatus,
      cancelReason: stay.cancelReason,
      cancelRequestedAt: stay.cancelRequestedAt,
      cancelReviewedAt: stay.cancelReviewedAt,
      cancelReviewNote: stay.cancelReviewNote,
      refundAmount: money(stay.refundAmount),
      /** Of refundAmount, what is still held for the customer until it is handed back or its wallet deposit is approved. */
      heldAmount: toSar(stay.customerHolds.reduce((sum, row) => sum + toHalalas(row.remaining), 0)),
      createdAt: stay.createdAt,
      canCancel: stay.status === 'CONFIRMED' && checkInStarts(stay.checkIn) > new Date(),
      canRate: !stay.rating && stay.status !== 'CANCELLED' && stay.checkOut <= today,
      rating: stay.rating ? { rating: stay.rating.rating, comment: stay.rating.comment } : null,
    };
  }

  /** What the policy would give back now (or at the customer's request, so a slow review never costs them); staff still decide. */
  private async cancellationInfo(stay: StayRow) {
    const terms = await this.cancellationTerms();
    const at = stay.status === 'CANCEL_REQUESTED' && stay.cancelRequestedAt ? stay.cancelRequestedAt : new Date();
    const starts = checkInStarts(stay.checkIn);
    const daysLeft = daysUntil(starts, at);
    const rule = applicableRule(terms.rules, daysLeft);
    // What was actually paid: a branch stay may still owe part of its price.
    const paid = this.paidOf(stay);
    let suggested: number;
    if (starts <= at) suggested = 0;
    else if (terms.rules.length === 0) suggested = paid;
    else suggested = percentRefund(paid, rule?.percent ?? 0);
    return { mode: terms.mode, text: terms.text, rules: terms.rules, daysLeft, rule, suggestedRefund: toSar(suggested) };
  }

  private async ownStay(userId: string, id: string) {
    const stay = await this.prisma.stayBooking.findUnique({ where: { id }, include: STAY_INCLUDE });
    if (!stay || stay.userId !== userId) throw new NotFoundException('حجز السكن غير موجود');
    return stay;
  }

  async mine(userId: string) {
    const stays = await this.prisma.stayBooking.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, include: STAY_INCLUDE });
    return stays.map((stay) => this.toItem(stay));
  }

  async mineDetail(userId: string, id: string) {
    const stay = await this.ownStay(userId, id);
    return { ...this.toItem(stay), cancellation: await this.cancellationInfo(stay) };
  }

  /** Locks the stay's row so two decisions on it cannot both go through. */
  private async lockStay(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "StayBooking" WHERE "id" = ${id} FOR UPDATE`;
    const stay = await tx.stayBooking.findUnique({ where: { id }, include: { ...STAY_INCLUDE, user: { select: { name: true, phone: true } } } });
    if (!stay) throw new NotFoundException('حجز السكن غير موجود');
    return stay;
  }

  async requestCancel(userId: string, id: string, reason?: string) {
    await this.prisma.$transaction(async (tx) => {
      const stay = await this.lockStay(tx, id);
      if (stay.userId !== userId) throw new NotFoundException('حجز السكن غير موجود');
      if (stay.status !== 'CONFIRMED') throw new BadRequestException('لا يمكن طلب إلغاء هذا الحجز في حالته الحالية');
      if (checkInStarts(stay.checkIn) <= new Date()) throw new BadRequestException('بدأ موعد الدخول ولا يمكن طلب الإلغاء');
      await tx.stayBooking.update({ where: { id }, data: { status: 'CANCEL_REQUESTED', cancelReason: reason || null, cancelRequestedAt: new Date() } });
      await this.notifications.toStaff(tx, 'STAFF_STAY_CANCEL_REQUEST', ['hotels.book'], {
        bookingReference: stay.reference,
        hotelName: stay.hotel.name,
        checkInDate: dayOf(stay.checkIn),
        customerName: stay.user.name,
        customerPhone: stay.user.phone,
        cancelReason: reason,
      }, { exceptUserId: userId });
    }, TX_OPTIONS);
    return this.toItem(await this.ownStay(userId, id));
  }

  async rate(userId: string, id: string, dto: RateStayDto) {
    const stay = await this.ownStay(userId, id);
    if (stay.rating) throw new ConflictException('قيّمت هذه الإقامة من قبل');
    if (stay.status === 'CANCELLED') throw new BadRequestException('لا يمكن تقييم حجز ملغى');
    if (stay.checkOut > todayDate()) throw new BadRequestException('يمكنك التقييم بعد موعد الخروج من الفندق');
    try {
      await this.prisma.hotelRating.create({
        data: { stayBookingId: id, hotelId: stay.hotelId, userId, rating: dto.rating, comment: dto.comment || null },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictException('قيّمت هذه الإقامة من قبل');
      throw err;
    }
    return this.toItem(await this.ownStay(userId, id));
  }

  // ---------------------------------------------------------------- staff

  /**
   * What the company pays the hotel for an early check-in on the stay's first night, in riyals: the hotel's early check-in rate
   * (half its private-room night when none is set) for each room, or each guest when the hotel bills by the bed.
   */
  private async earlyCheckInCost(db: Prisma.TransactionClient, hotelId: string, guests: number, rooms: number) {
    const hotel = await db.hotel.findUnique({ where: { id: hotelId }, select: { nightlyRate: true, privateNightlyRate: true, earlyCheckInRate: true, rateUnit: true } });
    if (!hotel) throw new NotFoundException('الفندق غير موجود');
    const rate = earlyCheckInRateOf(hotel.earlyCheckInRate, toHalalas(hotel.privateNightlyRate ?? hotel.nightlyRate));
    return toSar(rate * (hotel.rateUnit === 'BED' ? guests : rooms));
  }

  /** Staff-only fields of a stay: whether it starts with an early check-in, and its cost for those who may see hotel rates. */
  private staffFields(stay: { earlyCheckIn: boolean; earlyCheckInCost: Prisma.Decimal | null }, canSeeRates: boolean) {
    return { earlyCheckIn: stay.earlyCheckIn, ...(canSeeRates && { earlyCheckInCost: money(stay.earlyCheckInCost) }) };
  }

  // ---------------------------------------------------------------- branch reach

  /**
   * The stays an employee may see and act on, by the bookings page's rule: their cities' with a bookings permission «مدينته» (every one for an
   * admin or cities.all); otherwise their own branch's and a marketer's own (no branch: every branch approves and collects
   * them). An employee of the head office (no branch) has the stays with no branch, the app's and website's among them.
   * No actor (an internal caller): no limit.
   */
  private async stayReach(actor?: ScopedActor | null): Promise<Prisma.StayBookingWhereInput> {
    const limit = await branchLimitOf(this.prisma, actor, 'bookings.all_branches');
    if (limit.all) return {};
    // Every branch of the employee's cities with a bookings permission «مدينته» (the old key name stands for them), otherwise their own.
    const branches: Prisma.StayBookingWhereInput = limit.branchIds.length ? { branchId: { in: limit.branchIds } } : { branchId: limit.branchId };
    return { OR: [branches, { branchId: null, marketerId: { not: null } }] };
  }

  /** One stay, refused when it lies outside the employee's reach (a missing stay stays not found). */
  private async assertStayReach(actor: ScopedActor | null | undefined, id: string) {
    const reach = await this.stayReach(actor);
    if (!Object.keys(reach).length) return;
    if (await this.prisma.stayBooking.count({ where: { AND: [{ id }, reach] } })) return;
    if (await this.prisma.stayBooking.count({ where: { id } })) throw new ForbiddenException('حجز السكن هذا خارج نطاق فرعك');
  }

  /** Marks or clears the early check-in on a stay; the cost is taken at today's hotel rate. Never reaches the customer. */
  async setEarlyCheckIn(id: string, earlyCheckIn: boolean, actor?: ScopedActor) {
    await this.assertStayReach(actor, id);
    await this.prisma.$transaction(async (tx) => {
      const stay = await this.lockStay(tx, id);
      if (stay.status === 'CANCELLED') throw new ConflictException('حجز السكن ملغى');
      await tx.stayBooking.update({
        where: { id },
        data: earlyCheckIn
          ? { earlyCheckIn: true, earlyCheckInCost: await this.earlyCheckInCost(tx, stay.hotelId, stay.guests, stay.rooms) }
          : { earlyCheckIn: false, earlyCheckInCost: null },
      });
    }, TX_OPTIONS);
    return { id, earlyCheckIn };
  }

  async adminList(query: AdminStaysQuery, canSeeRates = false, actor?: ScopedActor) {
    const today = todayDate();
    const where: Prisma.StayBookingWhereInput[] = [];
    // Held to one branch: its stays (and marketers' own); another branch named in the filter is refused.
    const reach = await this.stayReach(actor);
    if (Object.keys(reach).length) {
      const own = await branchLimitOf(this.prisma, actor, 'bookings.all_branches');
      if (query.branchId && !own.all && query.branchId !== own.branchId && !own.branchIds.includes(query.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      where.push(reach);
    }
    // One city (checked against the employee's cities): the stays its branches sold.
    if (query.cityId) where.push({ branchId: { in: (await scopedBranchIds(this.prisma, actor, { cityId: query.cityId }, 'bookings.all_branches')) ?? [] } });
    if (query.status === 'COMPLETED') where.push({ status: 'CONFIRMED', checkOut: { lte: today } });
    else if (query.status === 'CONFIRMED') where.push({ status: 'CONFIRMED', checkOut: { gt: today } });
    else if (query.status) where.push({ status: query.status });
    if (query.hotelId) where.push({ hotelId: query.hotelId });
    if (query.source) where.push({ source: query.source });
    if (query.branchId) where.push({ branchId: query.branchId });
    if (query.unpaid) where.push({ paymentStatus: { in: ['PENDING', 'PARTIAL'] }, status: { not: 'CANCELLED' } });
    if (query.city) where.push({ city: query.city });
    if (query.from) where.push({ checkIn: { gte: dateOnly(query.from) } });
    if (query.to) where.push({ checkIn: { lte: dateOnly(query.to) } });
    if (query.search) {
      const q = query.search;
      where.push({
        OR: [
          { reference: { contains: q, mode: 'insensitive' } },
          { user: { name: { contains: q, mode: 'insensitive' } } },
          { user: { phone: { contains: q } } },
          { hotel: { name: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
    const page = query.page ?? 1;
    const [rows, total] = await Promise.all([
      this.prisma.stayBooking.findMany({
        where: { AND: where },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: ADMIN_STAY_INCLUDE,
      }),
      this.prisma.stayBooking.count({ where: { AND: where } }),
    ]);
    return { items: rows.map((row) => ({ ...this.toItem(row), ...this.staffFields(row, canSeeRates), customer: row.user })), total };
  }

  async adminDetail(id: string, canSeeRates = false, actor?: ScopedActor) {
    await this.assertStayReach(actor, id);
    const stay = await this.prisma.stayBooking.findUnique({ where: { id }, include: ADMIN_STAY_INCLUDE });
    if (!stay) throw new NotFoundException('حجز السكن غير موجود');
    return { ...this.toItem(stay), ...this.staffFields(stay, canSeeRates), customer: stay.user, cancellation: await this.cancellationInfo(stay) };
  }

  /**
   * What the stay's printed papers need beyond the stay itself: the seller as the invoice settings name it, the amount in words
   * and the tax authority's QR (phase 1, built from the stay's own figures; stays have no signed e-invoice).
   */
  async printable(id: string, actor?: ScopedActor) {
    // The customer's papers: the early check-in is between the company and the hotel, so it stays off them.
    const { earlyCheckIn: _early, ...stay } = await this.adminDetail(id, false, actor);
    const [settings, hotel] = await Promise.all([
      this.ledger.invoiceSettings(this.prisma),
      this.prisma.hotel.findUnique({ where: { id: stay.hotel.id }, select: { privateRoomPrice: true } }),
    ]);
    const seller = { name: settings.sellerName, tagline: settings.sellerTagline, vatNumber: settings.vatNumber, crNumber: settings.crNumber, city: settings.sellerCity };
    // The room card staff designed for this hotel's private rooms (or the general one), the same as trip travelers get.
    const guests = stay.guestList.length ? stay.guestList : stay.guestNames.map((fullName) => ({ fullName, phone: null }));
    const roomCard = await this.roomCards.forStay({
      reference: stay.reference,
      customerName: stay.customer.name,
      customerPhone: stay.customer.phone,
      hotel: stay.hotel,
      checkIn: new Date(`${stay.checkIn}T00:00:00Z`),
      checkOut: new Date(`${stay.checkOut}T00:00:00Z`),
      nights: stay.nights,
      guests,
    });
    return {
      ...stay,
      roomCard,
      // Today's price of the room; the stay's own total is what was charged.
      roomPrice: hotel?.privateRoomPrice == null ? null : Number(hotel.privateRoomPrice),
      seller,
      amountInWords: amountInWords(stay.totalPrice),
      qr: seller.vatNumber ? zatcaQr({ seller: seller.name, vatNumber: seller.vatNumber, issuedAt: new Date(stay.createdAt), total: stay.totalPrice, vat: stay.vatAmount }) : null,
      contacts: settings.invoiceContacts.split('\n').map((line) => line.trim()).filter(Boolean),
      footer: settings.invoiceFooter,
    };
  }

  /**
   * Sends the stay's card and invoice to the customer as pictures when the WhatsApp account takes free messages (UltraMsg).
   * Meta's account sends approved templates only, so there it answers sent: false and the panel opens a text message instead.
   */
  async sendWhatsapp(id: string, images: { data: string; caption?: string }[], text?: string, actor?: ScopedActor) {
    await this.assertStayReach(actor, id);
    const stay = await this.prisma.stayBooking.findUnique({ where: { id }, select: { user: { select: { phone: true } } } });
    if (!stay) throw new NotFoundException('حجز السكن غير موجود');
    if (!(await this.whatsapp.isFreeText()) || !(await this.whatsapp.isConfigured())) {
      return { sent: false, reason: 'حساب واتساب لا يرسل الصور، فتحنا رسالة نصية بدلها' };
    }
    try {
      for (const image of images) await this.whatsapp.sendImage(stay.user.phone, image.data, image.caption);
      if (text?.trim()) await this.whatsapp.sendText(stay.user.phone, text);
      return { sent: true };
    } catch (err) {
      if (err instanceof WhatsAppError) return { sent: false, reason: err.message };
      throw err;
    }
  }

  /**
   * Approves the customer's request, or cancels on staff's own decision. What was paid from the wallet returns to it; money
   * received online or at a branch is held for the customer until it is handed back or its wallet deposit is approved.
   */
  async adminCancel(actor: { userId: string; permissions?: string[] }, id: string, dto: AdminCancelStayDto) {
    await this.assertStayReach(actor, id);
    await this.prisma.$transaction(async (tx) => {
      const stay = await this.lockStay(tx, id);
      if (stay.status === 'CANCELLED') throw new ConflictException('الحجز ملغى من قبل');
      // Only what was paid can come back; a branch stay may still owe part of its price.
      const total = this.paidOf(stay);
      const refund = toHalalas(dto.refundAmount);
      if (refund > total) throw new BadRequestException(`المبلغ المسترد أكبر من المدفوع في الحجز ${toSar(total).toFixed(2)} ر.س`);
      const split = splitHeldRefund(refund, total - toHalalas(stay.walletAmount));
      await tx.stayBooking.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          refundAmount: toSar(refund),
          // Refunded only once nothing of it is still held (customer-holds settles the rest).
          ...(refund > 0 && split.held === 0 && { paymentStatus: refund >= total ? 'REFUNDED' : 'PARTIALLY_REFUNDED' }),
          cancelReviewedAt: new Date(),
          cancelReviewedById: actor.userId,
          cancelReviewNote: dto.note || null,
        },
      });
      await this.holdLedger.create(tx, { source: 'STAY', stayBookingId: id, amount: split.held, note: dto.note || 'إلغاء حجز السكن', actorId: actor.userId });
      if (split.wallet > 0) {
        await this.wallet.apply(tx, {
          userId: stay.userId,
          amount: toSar(split.wallet),
          // Ordinary money: the stay was paid from the ordinary balance, never from transport-only credit.
          transportAmount: 0,
          type: 'REFUND',
          description: `استرداد حجز سكن ${stay.hotel.name} رقم ${stay.reference}`,
          createdById: actor.userId,
        });
      }
      await this.notifications.toUser(tx, 'STAY_CANCELLED', stay.userId, {
        bookingReference: stay.reference,
        hotelName: stay.hotel.name,
        checkInDate: dayOf(stay.checkIn),
        refundAmount: formatSar(toSar(split.wallet)),
        heldAmount: formatSar(toSar(split.held)),
        reviewNote: dto.note,
      });
    }, TX_OPTIONS);
    return this.adminDetail(id);
  }

  async rejectCancel(actor: { userId: string; permissions?: string[] }, id: string, note?: string) {
    await this.assertStayReach(actor, id);
    await this.prisma.$transaction(async (tx) => {
      const stay = await this.lockStay(tx, id);
      if (stay.status !== 'CANCEL_REQUESTED') throw new ConflictException('لا يوجد طلب إلغاء قيد المراجعة لهذا الحجز');
      await tx.stayBooking.update({
        where: { id },
        data: { status: 'CONFIRMED', cancelReviewedAt: new Date(), cancelReviewedById: actor.userId, cancelReviewNote: note || null },
      });
      await this.notifications.toUser(tx, 'STAY_CANCEL_REJECTED', stay.userId, {
        bookingReference: stay.reference,
        hotelName: stay.hotel.name,
        checkInDate: dayOf(stay.checkIn),
        reviewNote: note,
      });
    }, TX_OPTIONS);
    return this.adminDetail(id);
  }

  // ---------------------------------------------------------------- branch (panel) bookings

  /** The nights between two calendar days, checked the same way for the quote and the booking. */
  private branchNights(checkIn: string, checkOut: string) {
    const start = this.parseCheckIn(checkIn);
    const end = dateOnly(checkOut);
    if (Number.isNaN(end.getTime()) || dayOf(end) !== checkOut) throw new BadRequestException('تاريخ الخروج غير صحيح');
    const nights = Math.round((end.getTime() - start.getTime()) / DAY_MS);
    if (nights < 1) throw new BadRequestException('تاريخ الخروج يجب أن يكون بعد تاريخ الدخول');
    if (nights > MAX_STAY_NIGHTS) throw new BadRequestException(`الحد الأقصى ${MAX_STAY_NIGHTS} ليلة`);
    return { checkInDate: start, checkOutDate: end, nights };
  }

  /** The price a branch sells a stay at: the same private-room price as the app, never typed by the employee. */
  private async computeBranchQuote(db: Prisma.TransactionClient, dto: BranchStayQuoteDto) {
    const { checkInDate, checkOutDate, nights } = this.branchNights(dto.checkIn, dto.checkOut);
    const hotel = await db.hotel.findUnique({ where: { id: dto.hotelId }, select: HOTEL_PRICE_SELECT });
    if (!hotel?.isActive) throw new BadRequestException('الفندق غير موجود أو موقوف');
    const priced = this.priceStay(hotel, dto.guests, nights);
    if (!priced) throw new BadRequestException(`لا يوجد سعر للغرفة الخاصة في ${hotel.name}، أضفه من صفحة الفنادق`);
    const vatRate = await this.vatRate(db);
    const vat = Math.round((priced.amount * vatRate) / (100 + vatRate));
    return {
      hotel,
      checkInDate,
      checkOutDate,
      nights,
      rooms: priced.rooms,
      total: priced.amount,
      vat,
      publicQuote: {
        hotelId: hotel.id,
        hotelName: hotel.name,
        city: hotel.city.trim(),
        checkIn: dto.checkIn,
        checkOut: dto.checkOut,
        nights,
        guests: dto.guests,
        rooms: priced.rooms,
        roomCapacity: hotel.privateRoomCapacity,
        roomPrice: money(hotel.privateRoomPrice),
        vatRate,
        subtotal: toSar(priced.amount - vat),
        vatAmount: toSar(vat),
        total: toSar(priced.amount),
      },
    };
  }

  async branchQuote(dto: BranchStayQuoteDto, actor?: CashActor) {
    // A marketer learns before saving that stays are not switched on for them.
    const seller = actor ? await sellingMarketer(this.prisma, actor) : null;
    if (seller) assertMarketerMayBook(seller, 'stays');
    return (await this.computeBranchQuote(this.prisma, dto)).publicQuote;
  }

  /**
   * A stay an office employee books for a customer at the counter. The customer's account is found or made from the phone,
   * as for a counter trip booking, so the stay shows in their app too. Payment may be partial: cash goes into the employee's
   * drawer, and what is left is collected later.
   */
  async branchCreate(actor: CashActor, dto: CreateBranchStayDto) {
    const payments = dto.payments ?? [];
    const fromWallet = toHalalas(dto.walletAmount ?? 0);
    if ((payments.length > 0 || fromWallet > 0) && !actor.permissions.includes('collections.collect')) {
      throw new ForbiddenException('ليست لديك صلاحية تحصيل الدفعات، سجّل الحجز دون دفع');
    }
    if (new Set(payments.map((payment) => payment.method)).size !== payments.length) throw new BadRequestException('طريقة الدفع مكررة');
    if (dto.guestList.length !== dto.guests) throw new BadRequestException('عدد النزلاء لا يطابق بياناتهم');

    const key = dto.idempotencyKey ? `${actor.userId}:branch:${dto.idempotencyKey}` : undefined;
    if (key) {
      const repeated = await this.prisma.stayBooking.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
      if (repeated) return this.adminDetail(repeated.id);
    }

    // A marketer books a stay for themselves when switched on for them: unpaid, from no branch, credited to them.
    const seller = await sellingMarketer(this.prisma, actor);
    if (seller) {
      assertMarketerMayBook(seller, 'stays');
      if (payments.length > 0 || fromWallet > 0) throw new ForbiddenException('المسوّق لا يستلم دفعات، يُسجَّل الحجز غير مدفوع ويدفع العميل في الفرع');
      await assertMarketerUnderCap(this.prisma, this.appSettings, seller);
    }
    // A marketer allowed to book directly confirms the stay at once; any other waits for a cashier's approval.
    const awaitsApproval = !!seller && !seller.powers.direct;
    const branchId = seller ? null : await this.branchBookings.sellingBranch(actor, dto.branchId);
    const takesCash = payments.some((payment) => payment.method === 'CASH');
    if (takesCash) await this.cash.assertBranchAccess(actor, branchId!);
    const phone = normalizeSaudiPhone(dto.customer.phone);
    const guestList = dto.guestList.map((guest, index) => ({
      fullName: guest.fullName,
      idNumber: guest.nationalId || (index === 0 ? dto.customer.idNumber : null) || null,
      phone: guest.phone?.trim() ? normalizeSaudiPhone(guest.phone) : index === 0 ? phone : null,
      gender: guest.gender ?? (index === 0 ? dto.customer.gender : null) ?? null,
      nationality: guest.nationality ?? (index === 0 ? dto.customer.nationality : null) ?? null,
      birthDate: birthDay(birthDateOf(guest.birthDate ?? (index === 0 ? dto.customer.birthDate : null), 'النزيل')),
    }));

    try {
      const id = await this.prisma.$transaction(async (tx) => {
        // Branch first, the same order as every other drawer write, so these cannot deadlock.
        if (takesCash) await this.cash.openDrawer(tx, branchId!, actor);
        const quote = await this.computeBranchQuote(tx, dto);
        const paying = payments.reduce((sum, payment) => sum + toHalalas(payment.amount), 0) + fromWallet;
        if (paying > quote.total) throw new BadRequestException(`مجموع الدفعات أكبر من قيمة الحجز (${toSar(quote.total)} ر.س)`);
        const customer = await this.branchBookings.customerFor(tx, phone, dto.customer);
        const reference = `ST-${randomCode(8)}`;
        const stay = await tx.stayBooking.create({
          data: {
            reference,
            userId: customer.id,
            hotelId: quote.hotel.id,
            city: quote.hotel.city.trim(),
            checkIn: quote.checkInDate,
            checkOut: quote.checkOutDate,
            nights: quote.nights,
            roomChoice: 'PRIVATE',
            guests: dto.guests,
            rooms: quote.rooms,
            guestNames: guestList.map((guest) => guest.fullName),
            guestList,
            notes: dto.notes || null,
            ...(dto.earlyCheckIn && { earlyCheckIn: true, earlyCheckInCost: await this.earlyCheckInCost(tx, quote.hotel.id, dto.guests, quote.rooms) }),
            subtotal: toSar(quote.total),
            vatAmount: toSar(quote.vat),
            totalPrice: toSar(quote.total),
            walletAmount: toSar(fromWallet),
            paymentMethod: fromWallet > 0 ? 'wallet' : '',
            paymentStatus: quote.total === fromWallet ? 'COMPLETED' : fromWallet > 0 ? 'PARTIAL' : 'PENDING',
            source: 'BRANCH',
            branchId,
            // A marketer's own stay waits for a cashier's approval before it is confirmed to the customer.
            ...(seller && {
              marketerId: seller.id,
              marketerCode: seller.code,
              marketerEmployeeId: seller.employeeId,
              ...(awaitsApproval
                ? { marketerApproval: 'PENDING' as const }
                : { marketerApproval: 'APPROVED' as const, marketerApprovedById: actor.userId, marketerApprovedByName: `حجز مباشر من المسوّق ${seller.employeeName ?? seller.name}`, marketerApprovedAt: new Date() }),
            }),
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            idempotencyKey: key,
          },
        });
        if (fromWallet > 0) {
          await this.wallet.apply(tx, {
            userId: customer.id,
            amount: -toSar(fromWallet),
            // Housing is never paid from transport-only credit.
            transportAmount: 0,
            type: 'DEBIT_SPENT',
            description: `دفع حجز سكن ${quote.hotel.name} رقم ${reference} من الفرع`,
            createdById: actor.userId,
          });
        }
        for (const payment of payments) await this.collectInTx(tx, actor, stay.id, { ...payment, branchId: branchId! });
        // The customer's first booking through a marketer makes them that marketer's, as with trips.
        if (seller) await tx.user.updateMany({ where: { id: customer.id, attributedMarketerId: null }, data: { attributedMarketerId: seller.id } });
        if (!awaitsApproval) await this.notifications.toUser(tx, 'STAY_CONFIRMED', customer.id, {
          bookingReference: reference,
          hotelName: quote.hotel.name,
          checkInDate: dayOf(quote.checkInDate),
          nights: quote.nights,
          totalPrice: formatSar(toSar(quote.total)),
        });
        return stay.id;
      }, TX_OPTIONS);
      return this.adminDetail(id);
    } catch (err) {
      // A retry that lost the race with itself gets the stay its twin already saved.
      if (key && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const repeated = await this.prisma.stayBooking.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
        if (repeated) return this.adminDetail(repeated.id);
      }
      throw err;
    }
  }

  /** A cashier approves a marketer's own stay: confirmed to the customer, still unpaid, collected at a branch. */
  async approveMarketerStay(actor: CashActor, id: string) {
    await this.assertStayReach(actor, id);
    await this.prisma.$transaction(async (tx) => {
      const stay = await this.lockStay(tx, id);
      if (stay.marketerApproval !== 'PENDING' || stay.status === 'CANCELLED') throw new ConflictException('هذا الحجز لم يعد ينتظر الموافقة، ربما ردّ عليه كاشير آخر');
      await tx.stayBooking.update({
        where: { id },
        data: { marketerApproval: 'APPROVED', marketerApprovedById: actor.userId, marketerApprovedByName: actor.name ?? null, marketerApprovedAt: new Date() },
      });
      await this.notifications.toUser(tx, 'STAY_CONFIRMED', stay.userId, {
        bookingReference: stay.reference,
        hotelName: stay.hotel.name,
        checkInDate: dayOf(stay.checkIn),
        nights: stay.nights,
        totalPrice: formatSar(Number(stay.totalPrice)),
      });
    }, TX_OPTIONS);
    return this.adminDetail(id);
  }

  /** A cashier declines a marketer's own stay: cancelled, nothing was paid. */
  async declineMarketerStay(actor: CashActor, id: string, reason: string) {
    const note = reason?.trim();
    if (!note) throw new BadRequestException('اكتب سبب رفض الحجز');
    await this.assertStayReach(actor, id);
    await this.prisma.$transaction(async (tx) => {
      const stay = await this.lockStay(tx, id);
      if (stay.marketerApproval !== 'PENDING' || stay.status === 'CANCELLED') throw new ConflictException('هذا الحجز لم يعد ينتظر الموافقة، ربما ردّ عليه كاشير آخر');
      await tx.stayBooking.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelReason: `رفض حجز المسوّق: ${note}`,
          cancelReviewedAt: new Date(),
          cancelReviewedById: actor.userId,
          marketerApproval: 'DECLINED',
          marketerApprovedById: actor.userId,
          marketerApprovedByName: actor.name ?? null,
          marketerApprovedAt: new Date(),
          marketerDeclineReason: note,
        },
      });
    }, TX_OPTIONS);
    return { ok: true };
  }

  /** Money taken later for a stay that still owes part of its price. */
  async collect(actor: CashActor, id: string, dto: CollectStayDto) {
    const stay = await this.prisma.stayBooking.findUnique({ where: { id }, select: { branchId: true } });
    if (!stay) throw new NotFoundException('حجز السكن غير موجود');
    await this.assertStayReach(actor, id);
    const branchId = dto.branchId ?? stay.branchId ?? (await this.branchBookings.sellingBranch(actor));
    if (dto.method === 'CASH') await this.cash.assertBranchAccess(actor, branchId);
    await this.prisma.$transaction(async (tx) => {
      if (dto.method === 'CASH') await this.cash.openDrawer(tx, branchId, actor);
      await this.collectInTx(tx, actor, id, { ...dto, branchId }, dto.idempotencyKey);
    }, TX_OPTIONS);
    return this.adminDetail(id);
  }

  /** Records one payment for a stay; cash also enters the employee's drawer, which the caller has already locked. */
  private async collectInTx(tx: Prisma.TransactionClient, actor: CashActor, id: string, payment: StayPaymentDto & { branchId: string }, idempotencyKey?: string) {
    const fullKey = idempotencyKey ? `${actor.userId}:${idempotencyKey}` : null;
    if (fullKey && (await tx.stayCollection.findUnique({ where: { idempotencyKey: fullKey } }))) return;
    const stay = await this.lockStay(tx, id);
    if (stay.status === 'CANCELLED') throw new ConflictException('هذا الحجز ملغى');
    if (stay.marketerApproval === 'PENDING') throw new ConflictException('حجز المسوّق ينتظر موافقة الكاشير قبل التحصيل');
    const remaining = toHalalas(stay.totalPrice) - this.paidOf(stay);
    const amount = toHalalas(payment.amount);
    if (remaining <= 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');
    if (amount <= 0 || amount > remaining) throw new BadRequestException(`المبلغ المستحق على الحجز ${formatSar(toSar(remaining))}`);
    await tx.stayCollection.create({
      data: {
        stayBookingId: id,
        method: payment.method,
        amount: payment.amount,
        branchId: payment.branchId,
        reference: payment.reference || null,
        idempotencyKey: fullKey,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
      },
    });
    if (payment.method === 'CASH') {
      const drawer = await this.cash.openDrawer(tx, payment.branchId, actor);
      await this.cash.addMovement(tx, actor, drawer.id, 'BOOKING_RECEIPT', payment.amount, { stayBookingId: id });
    }
    const methods = new Set([...stay.collections.map((row) => row.method), payment.method]);
    const left = remaining - amount;
    await tx.stayBooking.update({
      where: { id },
      data: {
        paymentMethod: methods.size > 1 ? 'mixed' : PAYMENT_METHOD[payment.method],
        paymentStatus: left === 0 ? 'COMPLETED' : 'PARTIAL',
      },
    });
  }

  async hotelRatings(hotelId: string) {
    const hotel = await this.prisma.hotel.findUnique({ where: { id: hotelId }, select: { id: true } });
    if (!hotel) throw new NotFoundException('الفندق غير موجود');
    const ratings = await this.prisma.hotelRating.findMany({
      where: { hotelId },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, name: true, phone: true } },
        stayBooking: { select: { id: true, reference: true, checkIn: true, checkOut: true } },
      },
    });
    return ratings.map(({ user, stayBooking, ...rating }) => ({
      id: rating.id,
      rating: rating.rating,
      comment: rating.comment,
      isHidden: rating.isHidden,
      createdAt: rating.createdAt,
      customer: user,
      stay: { id: stayBooking.id, reference: stayBooking.reference, checkIn: dayOf(stayBooking.checkIn), checkOut: dayOf(stayBooking.checkOut) },
    }));
  }

  async setRatingHidden(id: string, isHidden: boolean) {
    const rating = await this.prisma.hotelRating.findUnique({ where: { id }, select: { id: true } });
    if (!rating) throw new NotFoundException('التقييم غير موجود');
    return this.prisma.hotelRating.update({ where: { id }, data: { isHidden } });
  }
}
