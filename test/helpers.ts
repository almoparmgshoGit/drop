import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/common/services/prisma.service';
import { RedisService } from '../src/common/services/redis.service';

export const API = '/api/v1';
export const STAFF_PASSWORD = 'correct-horse-battery';

export async function createTestApp() {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ rawBody: true });
  configureApp(app);
  await app.init();
  return { app, prisma: app.get(PrismaService), redis: app.get(RedisService) };
}

export async function resetDatabase(prisma: PrismaService) {
  await prisma.$executeRawUnsafe(`
    TRUNCATE "PayrollRun","AppPresence","ChatMessage","Conversation","AppEvent","BookingCollection","CustodyAttachment","CashMovement","Custody","CashSession","Branch","AuditLog","BookingEvent","LoyaltyTransaction","LoyaltyRule","LoyaltyVoucher","TripLocation","HotelRoom","HotelBooking","Hotel","Payment","Ticket","BookingPassenger","Booking","Seat","BoardingPoint","ItineraryStop",
    "TripSupervisor","TripDriver","Accommodation","TripVisit","TripService","TripImage","Trip","Bus","BusOfficePayment","BusOfficeRate","BusOffice","PackageService",
    "PackageImage","Package","Service","RefreshToken","WalletTransaction","Coupon","Setting","NotificationTemplate","MessageDelivery","WhatsAppTemplate","Campaign","StationAlertRule","TripStationRule","StationAlert",
    "MonthSettlementApproval","AccountClosing","FixedExpensePosting","FixedExpensePayment","FixedExpenseAttachment","FixedExpense","RemittedSession","CashRemittanceAttachment","CashRemittance","GeneralExpense","User" CASCADE`);
}

/** Test trips leave days from now; this opens one to its crew and starts its boarding. */
export const openBoarding = (prisma: PrismaService, tripId: string) =>
  prisma.trip.update({
    where: { id: tripId },
    data: {
      departureTime: new Date(Date.now() + 20 * 3_600_000),
      arrivalTime: new Date(Date.now() + 25 * 3_600_000),
      crewOpensBeforeMinutes: 1440,
      boardingOpensBeforeMinutes: 1440,
    },
  });

let phoneCounter = 500000000;
export const nextPhone = () => `+966${++phoneCounter}`;

export async function loginPassenger(app: INestApplication, phone = nextPhone()) {
  const sent = await request(app.getHttpServer()).post(`${API}/auth/send-otp`).send({ phone }).expect(201);
  const res = await request(app.getHttpServer())
    .post(`${API}/auth/verify-otp`)
    .send({ phone, code: sent.body.devCode })
    .expect(201);
  return { ...res.body, phone, auth: { Authorization: `Bearer ${res.body.accessToken}` } };
}

// The ranks the migration gives existing accounts, so these users behave like real ones.
const RANK_OF_ROLE = { ADMIN: 'rank-admin', STAFF: 'rank-staff', DRIVER: 'rank-driver' } as const;

export async function createStaff(prisma: PrismaService, role: 'ADMIN' | 'STAFF' | 'DRIVER', phone = nextPhone(), rankId: string = RANK_OF_ROLE[role]) {
  const user = await prisma.user.create({
    data: { phone, role, rankId, name: `${role} user`, passwordHash: await argon2.hash(STAFF_PASSWORD), isVerified: true },
  });
  return user;
}

export async function loginStaff(app: INestApplication, phone: string) {
  const res = await request(app.getHttpServer())
    .post(`${API}/auth/login`)
    .send({ phone, password: STAFF_PASSWORD })
    .expect(201);
  return { ...res.body, auth: { Authorization: `Bearer ${res.body.accessToken}` } };
}

let tripCounter = 0;
export function tripPayload(overrides: Record<string, unknown> = {}) {
  const departure = Date.now() + 3 * 24 * 60 * 60 * 1000 + tripCounter * 2 * 24 * 60 * 60 * 1000;
  return {
    tripCode: `T${++tripCounter}`,
    origin: 'ينبع',
    destination: 'مكة المكرمة',
    departureTime: new Date(departure).toISOString(),
    arrivalTime: new Date(departure + 5 * 60 * 60 * 1000).toISOString(),
    price: 180,
    tripStatus: 'PUBLISHED',
    boardingPoints: [{ name: 'فرع ينبع', time: '05:15', address: 'الشارع الرئيسي' }],
    ...overrides,
  };
}

/** A valid iqama: starts with 2 and ends in the check digit the server verifies. */
export function validIqama(seed: number) {
  const body = `2${String(Math.abs(Math.trunc(seed)) % 100_000_000).padStart(8, '0')}`;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const digit = Number(body[i]);
    sum += i % 2 === 0 ? Math.floor((digit * 2) / 10) + ((digit * 2) % 10) : digit;
  }
  return `${body}${(10 - (sum % 10)) % 10}`;
}

let identityCounter = Math.floor(Date.now() / 1000) % 1_000_000;
/** The official details every new employee or driver now has to be registered with. */
export const officialDetails = () => ({ nationality: 'باكستاني', gender: 'MALE', idType: 'IQAMA', idNumber: validIqama(++identityCounter), birthDate: '1990-05-01', idIssueDate: '2024-01-15', idExpiryDate: '2030-06-30' });

/** Permissions as an ordinary rank stores them for the cashier program: panel keys on an ordinary rank open nothing. "x@city" reaches the whole city. */
export const cashierKeys = (keys: string[]) => keys.map((key) => `cashier:${key}`);

/** Lets an employee into the control panel with exactly these permissions: a panel role held as an additional rank, as «مستخدمو لوحة التحكم» gives it. */
export async function givePanelRole(prisma: PrismaService, userId: string, permissions: string[]) {
  const id = `test-panel-${userId}`;
  await prisma.rank.upsert({ where: { id }, create: { id, name: id, role: 'STAFF', jobId: 'job-panel', panel: true, permissions }, update: { permissions } });
  await prisma.userRank.upsert({ where: { userId_rankId: { userId, rankId: id } }, create: { userId, rankId: id }, update: {} });
  return id;
}

/**
 * Opens a cashier's own box: booking cash goes through one only, never through the branch's main box. The branch's main
 * box must be open and hold the float. The holder must work at the branch and book (bookings.create).
 */
export async function openCashierBox(app: INestApplication, auth: Record<string, string>, branchId: string, holderId: string, openingBalance = 0) {
  const res = await request(app.getHttpServer()).post(`${API}/cash/branches/${branchId}/cashier-boxes`).set(auth).send({ holderId, openingBalance }).expect(201);
  return res.body as { id: string };
}

/** An active branch of a city: staff permissions work on the employee's own branch, or («@city») on every branch of its city. */
export const createBranch = (prisma: PrismaService, cityId = 'city-yanbu') =>
  prisma.branch.create({ data: { name: `فرع اختبار ${randomUUID().slice(0, 8)}`, cityId } });

/**
 * Signs in an employee who works at a branch, as every real one does. `permissions` gives them a rank of their own holding
 * exactly these stored keys ("cashier:bookings.view@city", "team:crew.board"); without it they hold `rankId`.
 * `panelPermissions` are held through a panel role, the only way into the panel.
 */
export async function loginBranchStaff(
  app: INestApplication,
  prisma: PrismaService,
  options: { rankId?: string; permissions?: string[]; panelPermissions?: string[]; branchId?: string } = {},
) {
  const makeRank = (permissions: string[], panel: boolean) => {
    const id = `test-rank-${randomUUID()}`;
    return prisma.rank.create({ data: { id, name: id, role: 'STAFF', jobId: panel ? 'job-panel' : 'job-office', panel, permissions } });
  };
  const rankId = options.permissions || options.panelPermissions ? (await makeRank(options.permissions ?? [], false)).id : options.rankId;
  const user = await createStaff(prisma, 'STAFF', nextPhone(), rankId);
  const branchId = options.branchId ?? (await createBranch(prisma)).id;
  await prisma.user.update({ where: { id: user.id }, data: { branchId } });
  if (options.panelPermissions) await prisma.userRank.create({ data: { userId: user.id, rankId: (await makeRank(options.panelPermissions, true)).id } });
  return { ...(await loginStaff(app, user.phone)), staff: user, branchId };
}
