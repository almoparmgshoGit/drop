import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { SinglesRange } from '../utils/singles-seats.util';
import { singlesRangeFromFamilyRows } from '../utils/seat-neighbours.util';
import { tripSeatLayout } from '../utils/bus-layout.util';
import { BusSeatsRow, SinglesSource, VEHICLE_TYPES_KEY, VehicleType, parseVehicleTypes, resolveBusSingles, typeOfBus } from '../utils/vehicle-types.util';
import { Prisma, SoloTravelerPolicy } from '@prisma/client';

/** Numbers the code used to hard-code; the panel can now change them, and these remain the values until it does. */
export const NUMBER_SETTINGS = {
  holdMinutes: 10,
  boardingOpensBeforeHours: 24,
  trackingOpensBeforeHours: 2,
  trackingClosesAfterHours: 2,
  supervisorContactOpensBeforeHours: 24,
  arrivalRadiusMeters: 300,
  /** From this many minutes before departure, a trip whose supervisor has not opened the app is raised to the office. */
  supervisorAppCheckBeforeMinutes: 60,
  /** A trip on the road with no position for this long is raised to the office. */
  trackingSilentAlertMinutes: 15,
  /** A bus's GPS device silent this long counts as offline, and the supervisor's phone takes over the map. */
  gpsDeviceStaleMinutes: 3,
  defaultCrewOpensBeforeMinutes: 1440,
  defaultBoardingOpensBeforeMinutes: 120,
  defaultBoardingClosesAfterMinutes: 60,
  /** The most travellers one booking takes: the app's search offers up to it, and a new trip starts with it as its own limit. */
  maxPassengersPerBooking: 5,
  defaultSinglesFromSeat: 26,
  defaultSinglesToSeat: 49,
  /** How full the whole bus must be (%) before a singles booking, finding its section full, may take family seats; a trip may set its own. */
  singlesOverflowPercent: 70,
  otpTtlMinutes: 5,
  otpMaxAttempts: 5,
  otpResendCooldownSeconds: 30,
  otpMaxSendsPerHour: 6,
  otpMaxFailuresPerDay: 15,
  loginMaxFailures: 5,
  loginLockMinutes: 15,
  walletAdjustDailyLimit: 1000,
  /** A payment voucher (سند صرف) above this waits for someone who may approve vouchers before any cash leaves. */
  voucherApprovalLimit: 3000,
  /** A payment voucher above this needs its invoice or receipt attached. */
  voucherAttachmentAbove: 1000,
  loyaltyAdjustDailyLimit: 1000,
  campaignMaxRecipients: 5000,
  /** Searches a day for an employee who may not browse customers or bookings, shared by both pages. */
  customerLookupDailyLimit: 100,
  /** Share of what was paid for those who did not travel. Zero means no policy: staff choose the amount. */
  ticketCompensationPercent: 0,
  // Social insurance (GOSI), as a percent of basic plus housing up to gosiMaxWage. Rates change by law; edit them here.
  gosiSaudiEmployeePercent: 9.75,
  gosiSaudiEmployerPercent: 11.75,
  gosiNonSaudiEmployeePercent: 0,
  gosiNonSaudiEmployerPercent: 2,
  gosiMaxWage: 45000,
  /** No payroll takes more than this share of the month's gross; the rest waits for the next month. */
  payrollMaxDeductionPercent: 50,
  /** Labour law: penalties take at most this many days of wage in a month. */
  penaltyMaxDaysPerMonth: 5,
  annualLeaveDays: 21,
  annualLeaveDaysAfterFiveYears: 30,
  /** Days of annual leave an employee may take beyond what they have earned. */
  annualLeaveMaxNegativeDays: 0,
  /** Sick leave within twelve months: paid in full, then partly, then unpaid. */
  sickFullPayDays: 30,
  sickPartialPayDays: 60,
  sickPartialPayPercent: 75,
  sickUnpaidDays: 30,
  /** The largest advance, in months of basic salary. */
  advanceMaxSalaryMonths: 1,
  advanceMaxInstallments: 12,
  advanceMinServiceMonths: 3,
  /** Labour law article 92: an installment takes at most this share of the wage. */
  advanceMaxInstallmentPercent: 10,
  /** Days before a month starts that the fixed weekly trips' drafts for it are made. */
  scheduleGenerateDaysBefore: 10,
  /** With bookings opening some days before the month, how many. */
  scheduleOpenDaysBefore: 7,
  /** How long seats offered to the next customer on a full trip's waiting list stay held for them. */
  waitlistOfferMinutes: 15,
  // The panel's own copies of settings the app also has. Unsaved, each follows the app's value (PANEL_FALLBACKS).
  /** The travellers limit a new trip's form suggests; the app's maxPassengersPerBooking is its search screen's. */
  panelMaxPassengersPerBooking: 5,
  /** How long before departure a trip joins the panel's live map, and how long after arrival it stays there. */
  panelTrackingOpensBeforeHours: 2,
  panelTrackingClosesAfterHours: 2,
  /** Days after arrival that a trip whose account is still open leaves the trips page's default view. */
  tripsHideEndedAfterDays: 30,
  /** Days after its account was closed that a trip leaves the trips page's default view; 0 hides it at once. */
  tripsHideClosedAfterDays: 3,
  /** The most cash a marketer may hold uncollected by the company, in SAR; 0 = no cap. Each marketer may have their own. */
  marketerCustodyLimit: 0,
  /** Days a marketer may keep collected cash before handing it in; 0 = no limit. Each marketer may have their own. */
  marketerCustodyMaxDays: 0,
  /** The smallest commission withdrawal a marketer may ask for from the team app, in SAR. */
  marketerMinWithdrawal: 200,
} as const;

/**
 * A panel copy left unsaved reads the app setting it was split from, so splitting the section changed no running value:
 * before the split both channels used the one key.
 */
export const PANEL_FALLBACKS: Partial<Record<keyof typeof NUMBER_SETTINGS, keyof typeof NUMBER_SETTINGS>> = {
  panelMaxPassengersPerBooking: 'maxPassengersPerBooking',
  panelTrackingOpensBeforeHours: 'trackingOpensBeforeHours',
  panelTrackingClosesAfterHours: 'trackingClosesAfterHours',
};

/** Every number setting with its saved value, a panel copy falling back to its app setting, else the default. */
export function resolveNumberSettings(saved: Map<string, number>): Record<keyof typeof NUMBER_SETTINGS, number> {
  const valid = (key: string) => {
    const value = saved.get(key);
    return value !== undefined && Number.isFinite(value) ? value : undefined;
  };
  return Object.fromEntries(
    (Object.keys(NUMBER_SETTINGS) as (keyof typeof NUMBER_SETTINGS)[]).map((key) => {
      const fallback = PANEL_FALLBACKS[key];
      return [key, valid(key) ?? (fallback ? (valid(fallback) ?? NUMBER_SETTINGS[fallback]) : NUMBER_SETTINGS[key])];
    }),
  ) as Record<keyof typeof NUMBER_SETTINGS, number>;
}

/** When booking opens on a weekly trip's monthly draft: once published, on the 1st of its month, or some days before that. */
export const BOOKING_OPENS_MODES = ['ON_PUBLISH', 'MONTH_START', 'DAYS_BEFORE'] as const;
export type BookingOpensMode = (typeof BOOKING_OPENS_MODES)[number];
export const SCHEDULE_TEXT_DEFAULTS: Record<string, string> = { scheduleBookingOpens: 'ON_PUBLISH' };

export const FLAG_SETTINGS = {
  maintenanceMode: false,
  bookingsEnabled: true,
  registrationEnabled: true,
  /** Off by default: it moves money with nobody approving each payment. */
  ticketCompensationAutomatic: false,
  /** Customers may join the waiting list of a full trip from the app. */
  waitlistEnabled: true,
  /** Once the bus sets off, the app keeps selling from the boarding points ahead of it. Off: the app stops at departure. */
  appBookingAfterDeparture: true,
  /** A woman travelling alone sits only next to a woman or an empty seat, in every booking channel and in trip merges. */
  soloWomanNeighborRule: true,
  /**
   * The company's fixed packages are offered to customers in the app and on the website. Off by default: customers see only
   * the package they build (صمم باقتك); the panel, branches and the cashier sell fixed packages either way.
   */
  appShowFixedPackages: false,
  /**
   * The panel and branches (never the app) may book past what the trip's state allows: after it set off (until its account
   * is closed), before its booking opening day, after sales were closed by hand. All off by default: the old rules.
   */
  panelBookingAfterDeparture: false,
  panelBookingBeforeOpening: false,
  panelBookingAfterSalesClosed: false,
} as const;

export type NumberSetting = keyof typeof NUMBER_SETTINGS;
export type FlagSetting = keyof typeof FLAG_SETTINGS;

export type PanelSales = { afterDeparture: boolean; beforeOpening: boolean; afterSalesClosed: boolean };

/**
 * A trip that has set off still takes panel bookings while its account is open: published or arrived, its own account and,
 * for a way back, its way there's not closed.
 */
export const panelDepartedOpenWhere: Prisma.TripWhereInput = {
  tripStatus: { in: ['PUBLISHED', 'COMPLETED'] },
  financeClosedAt: null,
  OR: [{ reverseOfTripId: null }, { reverseOf: { is: { financeClosedAt: null } } }],
};

export function isPanelDepartedOpen(trip: { tripStatus: string; financeClosedAt: Date | null; reverseOf?: { financeClosedAt: Date | null } | null }) {
  return (trip.tripStatus === 'PUBLISHED' || trip.tripStatus === 'COMPLETED') && !trip.financeClosedAt && !trip.reverseOf?.financeClosedAt;
}

/** Arabic duration after the preposition ب, as messages to the crew read it: بساعة، بساعتين، بـ 3 ساعات، بـ 24 ساعة. */
export function withinHours(hours: number) {
  if (hours === 1) return 'بساعة';
  if (hours === 2) return 'بساعتين';
  return `بـ ${hours} ${hours <= 10 ? 'ساعات' : 'ساعة'}`;
}

/**
 * Read from the database on each use rather than cached, so a saved change applies at once on every
 * server instance. These sit on paths that already query several tables.
 */
@Injectable()
export class AppSettingsService {
  constructor(private prisma: PrismaService) {}

  async numbers<K extends NumberSetting>(...keys: K[]): Promise<Record<K, number>> {
    const wanted = [...keys, ...keys.flatMap((key) => PANEL_FALLBACKS[key] ?? [])];
    const rows = await this.prisma.setting.findMany({ where: { key: { in: wanted } } });
    const all = resolveNumberSettings(new Map(rows.map((row) => [row.key, Number(row.value)])));
    return Object.fromEntries(keys.map((key) => [key, all[key]])) as Record<K, number>;
  }

  async number(key: NumberSetting) {
    return (await this.numbers(key))[key];
  }

  /**
   * The singles range and who may book alone in the family section; a trip without a bus follows the settings and keeps
   * solos with the singles. Given the trip, its own family rows (منطقة العوائل حتى الصف) come first.
   */
  async seatRules(busId: string | null | undefined, trip?: FamilyRowsTrip): Promise<{ range: SinglesRange; soloPolicy: SoloTravelerPolicy }> {
    const bus = busId ? await this.prisma.bus.findUnique({ where: { id: busId }, select: { soloTravelerPolicy: true } }) : null;
    return { range: trip ? await this.tripSinglesRange(trip) : await this.singlesRange(busId), soloPolicy: bus?.soloTravelerPolicy ?? 'SINGLES_ONLY' };
  }

  /**
   * A trip's singles range: behind its family rows when the trip sets them (a return with none takes its outbound's, as
   * they share the bus), otherwise the bus's or its vehicle type's range.
   */
  async tripSinglesRange(trip: FamilyRowsTrip): Promise<SinglesRange> {
    let rows = trip.familyRows ?? null;
    if (rows == null && trip.reverseOfTripId) {
      rows = (await this.prisma.trip.findUnique({ where: { id: trip.reverseOfTripId }, select: { familyRows: true } }))?.familyRows ?? null;
    }
    const fromRows = rows != null ? singlesRangeFromFamilyRows(tripSeatLayout(trip), rows) : null;
    return fromRows ?? this.singlesRange(trip.busId);
  }

  /**
   * How full the bus must be before singles, their section full, may take family seats: the trip's own percent, else its
   * vehicle type's, else the settings'.
   */
  async singlesOverflowPercent(trip: { singlesOverflowPercent?: number | null; busId: string | null }) {
    if (trip.singlesOverflowPercent != null) return trip.singlesOverflowPercent;
    return (await this.typeOverflowPercent(trip.busId)) ?? (await this.number('singlesOverflowPercent'));
  }

  /** The percent the bus's vehicle type sets, or null when it has no type or the type leaves it to the settings. */
  async typeOverflowPercent(busId: string | null | undefined): Promise<number | null> {
    if (!busId) return null;
    const bus = await this.prisma.bus.findUnique({ where: { id: busId }, select: { seatCount: true, vehicleTypeId: true } });
    if (!bus?.vehicleTypeId) return null;
    return typeOfBus(bus, await this.vehicleTypes())?.singlesOverflowPercent ?? null;
  }

  async vehicleTypes(): Promise<VehicleType[]> {
    const row = await this.prisma.setting.findUnique({ where: { key: VEHICLE_TYPES_KEY } });
    return parseVehicleTypes(row?.value);
  }

  /** The settings' own range, for a trip with no bus and as the base every vehicle without a range of its own is drawn from. */
  async defaultSinglesRange(): Promise<SinglesRange> {
    const defaults = await this.numbers('defaultSinglesFromSeat', 'defaultSinglesToSeat');
    return { from: defaults.defaultSinglesFromSeat, to: defaults.defaultSinglesToSeat };
  }

  /** Where singles sit on a vehicle row and where that came from: the vehicle itself, its type, or the settings. */
  async busSingles(bus: BusSeatsRow): Promise<{ range: SinglesRange; source: SinglesSource }> {
    const [types, settings] = await Promise.all([this.vehicleTypes(), this.defaultSinglesRange()]);
    return resolveBusSingles(bus, types, settings);
  }

  /** How long freed seats stay held for the next in the waiting list: the trip's own minutes, or the settings'. */
  async waitlistOfferMinutes(trip: { waitlistOfferMinutes?: number | null }) {
    return trip.waitlistOfferMinutes ?? (await this.number('waitlistOfferMinutes'));
  }

  /** The bus's range (its own, its type's or the settings' for its size), or the settings' while the trip has no bus yet. */
  async singlesRange(busId: string | null | undefined): Promise<SinglesRange> {
    const bus = busId
      ? await this.prisma.bus.findUnique({ where: { id: busId }, select: { seatCount: true, vehicleTypeId: true, singlesFromSeat: true, singlesToSeat: true } })
      : null;
    if (bus) return (await this.busSingles(bus)).range;
    return this.defaultSinglesRange();
  }

  /** How the fixed weekly trips are drafted month by month, and when booking on them opens. */
  async monthlySchedule() {
    const [numbers, row] = await Promise.all([
      this.numbers('scheduleGenerateDaysBefore', 'scheduleOpenDaysBefore'),
      this.prisma.setting.findUnique({ where: { key: 'scheduleBookingOpens' } }),
    ]);
    const mode = BOOKING_OPENS_MODES.find((value) => value === row?.value) ?? 'ON_PUBLISH';
    return { generateDaysBefore: numbers.scheduleGenerateDaysBefore, bookingOpens: mode as BookingOpensMode, openDaysBefore: numbers.scheduleOpenDaysBefore };
  }

  async flag(key: FlagSetting): Promise<boolean> {
    const row = await this.prisma.setting.findUnique({ where: { key } });
    return row ? row.value === 'true' : FLAG_SETTINGS[key];
  }

  /** What the panel's booking may pass over in a trip's state; see FLAG_SETTINGS. */
  async panelSales(): Promise<PanelSales> {
    const keys = ['panelBookingAfterDeparture', 'panelBookingBeforeOpening', 'panelBookingAfterSalesClosed'] as const;
    const rows = await this.prisma.setting.findMany({ where: { key: { in: [...keys] } } });
    const value = (key: (typeof keys)[number]) => {
      const row = rows.find((candidate) => candidate.key === key);
      return row ? row.value === 'true' : FLAG_SETTINGS[key];
    };
    return { afterDeparture: value('panelBookingAfterDeparture'), beforeOpening: value('panelBookingBeforeOpening'), afterSalesClosed: value('panelBookingAfterSalesClosed') };
  }

  /** Enforced here as well as in the app, because versions already on people's phones know nothing of these switches. */
  async assertBookingsOpen() {
    if (await this.flag('maintenanceMode')) throw new ServiceUnavailableException('التطبيق في وضع الصيانة حاليًا، حاول لاحقًا');
    if (!(await this.flag('bookingsEnabled'))) throw new ServiceUnavailableException('استقبال الحجوزات متوقف مؤقتًا، حاول لاحقًا');
  }
}

/** What a trip's own singles range is worked out from (AppSettingsService.tripSinglesRange). */
export type FamilyRowsTrip = { busId: string | null; familyRows?: number | null; seatLayout?: unknown; reverseOfTripId?: string | null };
