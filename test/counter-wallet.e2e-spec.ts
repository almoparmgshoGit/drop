import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { PrismaService } from '../src/common/services/prisma.service';
import { WalletService } from '../src/common/services/wallet.service';
import { API, createStaff, createTestApp, loginStaff, nextPhone, openCashierBox, resetDatabase, tripPayload, validIqama } from './helpers';

/** The customer's wallet as a way of paying at the counter: alone, beside cash and card, and never past what it may pay. */
describe('Paying from the wallet at the counter', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let wallet: WalletService;
  let admin: any;
  let clerk: any;
  let clerkId: string;
  let branchId: string;
  let hotelId: string;
  let trip: any;
  let back: any;
  let seat = 25;
  let ids = 9_000;
  const http = () => app.getHttpServer();

  const customerWith = async (ordinary: number, transportOnly = 0) => {
    const phone = nextPhone();
    const user = await prisma.user.create({ data: { phone, name: 'عبدالله العتيبي', role: 'PASSENGER' } });
    if (ordinary) await prisma.$transaction((tx) => wallet.apply(tx, { userId: user.id, amount: ordinary, type: 'REFUND', description: 'رصيد' }));
    if (transportOnly) await prisma.$transaction((tx) => wallet.apply(tx, { userId: user.id, amount: transportOnly, type: 'COMPENSATION', description: 'تعويض' }));
    return { id: user.id, phone: phone.replace('+966', '0') };
  };
  const balance = async (id: string) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    return [Number(user.walletBalance), Number(user.walletTransportBalance)];
  };
  const details = (phone: string) => ({ name: 'عبدالله العتيبي', phone, nationality: 'مصري', gender: 'MALE', idType: 'IQAMA', idNumber: validIqama(++ids) });
  const body = (phone: string, extra: Record<string, unknown> = {}) => ({
    kind: 'TRANSPORT_OUTBOUND',
    category: 'SINGLES',
    legs: [{ leg: 'OUTBOUND', tripId: trip.id, seats: [String(++seat)] }],
    customer: details(phone),
    passengers: [{ fullName: 'عبدالله العتيبي', nationalId: validIqama(++ids), gender: 'MALE' }],
    ...extra,
  });
  const book = (data: object, status = 201) => request(http()).post(`${API}/branch-bookings`).set(clerk.auth).send(data).expect(status);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    wallet = app.get(WalletService);
    await resetDatabase(prisma);
    admin = await loginStaff(app, (await createStaff(prisma, 'ADMIN')).phone);
    branchId = (await request(http()).post(`${API}/branches`).set(admin.auth).send({ name: 'فرع ينبع', code: 'ynb', city: 'ينبع', phone: '0500000000' }).expect(201)).body.id;
    const user = await createStaff(prisma, 'STAFF', nextPhone(), 'rank-branch-clerk');
    clerkId = user.id;
    await prisma.user.update({ where: { id: user.id }, data: { branchId } });
    clerk = await loginStaff(app, user.phone);
    trip = (await request(http()).post(`${API}/trips`).set(admin.auth).send(tripPayload({ price: 110 })).expect(201)).body;
    back = (await request(http()).post(`${API}/trips`).set(admin.auth).send(tripPayload({ price: 110, origin: 'مكة المكرمة', destination: 'ينبع' })).expect(201)).body;
    await prisma.trip.update({ where: { id: back.id }, data: { departureTime: new Date(new Date(trip.departureTime).getTime() + 2 * 86_400_000), arrivalTime: new Date(new Date(trip.departureTime).getTime() + 2 * 86_400_000 + 3_600_000) } });
    hotelId = (await prisma.hotel.create({
      data: { name: 'فندق إيلاف المشاعر', city: 'مكة المكرمة', nightlyRate: 200, bedPrice: 80, privateRoomPrice: 250, housingPriceMode: 'INCLUDED_IN_BASE', housingPricePeriod: 'PER_NIGHT', privateRoomPriceBasis: 'PER_ROOM', privateRoomCapacity: 4 },
    })).id;
    await request(http()).post(`${API}/cash/branches/${branchId}/sessions`).set(admin.auth).send({ openingBalance: 0 }).expect(201);
    await openCashierBox(app, admin.auth, branchId, clerkId);
  }, 60_000);

  afterAll(async () => {
    await resetDatabase(prisma);
    await app.close();
  });

  it('shows the balance by phone, and nothing for a stranger', async () => {
    const customer = await customerWith(60, 25);
    const seen = await request(http()).get(`${API}/branch-bookings/customer/wallet`).query({ phone: customer.phone }).set(clerk.auth).expect(200);
    expect(seen.body).toEqual({ balance: 85, transportOnly: 25 });
    const none = await request(http()).get(`${API}/branch-bookings/customer/wallet`).query({ phone: nextPhone() }).set(clerk.auth).expect(200);
    expect(none.body).toEqual({ balance: 0, transportOnly: 0 });
  });

  it('pays a whole booking, outside the drawer, under the employee’s name', async () => {
    const customer = await customerWith(200);
    const res = await book(body(customer.phone, { walletAmount: 110 }));
    expect(res.body).toMatchObject({ total: 110, paid: 110, remaining: 0 });
    expect(await balance(customer.id)).toEqual([90, 0]);
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: res.body.legs[0].id }, include: { payment: true, collections: true, cashMovements: true } });
    expect(booking.payment).toMatchObject({ status: 'COMPLETED', method: 'wallet_balance' });
    expect([Number(booking.payment!.amount), Number(booking.payment!.walletAmount)]).toEqual([0, 110]);
    expect(booking.collections).toHaveLength(0);
    expect(booking.cashMovements).toHaveLength(0);
    const line = await prisma.walletTransaction.findFirstOrThrow({ where: { bookingId: booking.id } });
    expect(line).toMatchObject({ type: 'DEBIT_SPENT', createdById: clerkId });
    expect(line.description).toContain(booking.bookingReference);
  });

  it('mixes the wallet with cash and card, and only the cash enters the drawer', async () => {
    const customer = await customerWith(30);
    const res = await book(body(customer.phone, { walletAmount: 30, payments: [{ method: 'CASH', amount: 50 }, { method: 'NETWORK', amount: 20 }] }));
    expect(res.body).toMatchObject({ total: 110, paid: 100, remaining: 10 });
    const moves = await prisma.cashMovement.findMany({ where: { bookingId: res.body.legs[0].id } });
    expect(moves.map((row) => Number(row.amount))).toEqual([50]);
    expect(await balance(customer.id)).toEqual([0, 0]);
  });

  it('refuses more than the balance or the price, taking nothing and freeing the seat', async () => {
    const customer = await customerWith(40);
    const short = body(customer.phone, { walletAmount: 41 });
    await book(short, 409);
    await book(body(customer.phone, { walletAmount: 40, payments: [{ method: 'NETWORK', amount: 80 }] }), 400);
    expect(await balance(customer.id)).toEqual([40, 0]);
    expect((await prisma.seat.findFirstOrThrow({ where: { tripId: trip.id, seatNumber: short.legs[0].seats[0] } })).isBooked).toBe(false);
  });

  it('lets two counters at once spend one balance once', async () => {
    const customer = await customerWith(110);
    const results = await Promise.all([1, 2].map(() => request(http()).post(`${API}/branch-bookings`).set(clerk.auth).send(body(customer.phone, { walletAmount: 110 }))));
    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await balance(customer.id)).toEqual([0, 0]);
  });

  it('spreads over both legs and spends transport-only credit on the tickets first', async () => {
    const customer = await customerWith(100, 150);
    const res = await book(body(customer.phone, {
      kind: 'TRANSPORT_ROUND',
      legs: [{ leg: 'OUTBOUND', tripId: trip.id, seats: [String(++seat)] }, { leg: 'RETURN', tripId: back.id, seats: [String(seat)] }],
      walletAmount: 180,
    }));
    expect(res.body).toMatchObject({ total: 220, paid: 180, remaining: 40 });
    expect(await balance(customer.id)).toEqual([70, 0]);
    const rows = await prisma.payment.findMany({ where: { bookingId: { in: res.body.legs.map((leg: any) => leg.id) } }, orderBy: { walletAmount: 'desc' } });
    expect(rows.map((row) => [Number(row.walletAmount), Number(row.walletTransportAmount), row.status])).toEqual([[110, 110, 'COMPLETED'], [70, 40, 'PENDING']]);
  });

  it('returns the wallet part to the wallet when the booking is cancelled', async () => {
    const customer = await customerWith(110);
    const res = await book(body(customer.phone, { walletAmount: 110 }));
    await request(http()).post(`${API}/bookings/${res.body.legs[0].id}/admin-cancel`).set(admin.auth).send({ refundAmount: 110, note: 'طلب العميل' }).expect((r) => expect([200, 201]).toContain(r.status));
    expect(await balance(customer.id)).toEqual([110, 0]);
  });

  it('keeps the wallet part through an edit and pays the difference from the wallet', async () => {
    const customer = await customerWith(300);
    const first = body(customer.phone, { walletAmount: 110 });
    const res = await book(first);
    const edited = await request(http())
      .post(`${API}/branch-bookings/edit/${res.body.legs[0].id}`)
      .set(admin.auth)
      .send({ ...first, branchId, legs: [{ leg: 'OUTBOUND', tripId: trip.id, seats: [String(++seat)] }], finalTotal: 150, priceReason: 'فرق سعر', reason: 'تعديل', walletAmount: 40 });
    expect(edited.body).toMatchObject({ total: 150, paid: 150, remaining: 0 });
    expect(await balance(customer.id)).toEqual([150, 0]);
    expect(await prisma.payment.findFirstOrThrow({ where: { bookingId: edited.body.legs[0].id } })).toMatchObject({ status: 'COMPLETED', method: 'wallet_balance' });
  });

  it('is refused without the collecting permission', async () => {
    const user = await createStaff(prisma, 'STAFF', nextPhone(), 'rank-branch-clerk');
    await prisma.user.update({ where: { id: user.id }, data: { branchId, revokedPermissions: ['cashier:collections.collect', 'collections.collect', 'team:collections.collect'] } });
    const other = await loginStaff(app, user.phone);
    const customer = await customerWith(110);
    await request(http()).get(`${API}/branch-bookings/customer/wallet`).query({ phone: customer.phone }).set(other.auth).expect(403);
    await request(http()).post(`${API}/branch-bookings`).set(other.auth).send(body(customer.phone, { walletAmount: 110 })).expect(403);
  });

  it('works from the team app for a cashier who may collect there, and only for them', async () => {
    const teamClerk = async (extraPermissions: string[]) => {
      const user = await createStaff(prisma, 'STAFF', nextPhone(), 'rank-branch-clerk');
      await prisma.user.update({ where: { id: user.id }, data: { branchId, extraPermissions } });
      return { ...(await loginStaff(app, user.phone)).auth, 'X-Durob-App': 'team' };
    };
    const customer = await customerWith(110);
    const may = await teamClerk(['team:bookings.create', 'team:collections.collect']);
    const context = await request(http()).get(`${API}/branch-bookings/context`).set(may).expect(200);
    expect(context.body.canTakePayment).toBe(true);
    const seen = await request(http()).get(`${API}/branch-bookings/customer/wallet`).query({ phone: customer.phone }).set(may).expect(200);
    expect(seen.body.balance).toBe(110);
    const res = await request(http()).post(`${API}/branch-bookings`).set(may).send(body(customer.phone, { branchId, walletAmount: 60, payments: [{ method: 'NETWORK', amount: 50 }] })).expect(201);
    expect(res.body).toMatchObject({ paid: 110, remaining: 0 });
    const mayNot = await teamClerk(['team:bookings.create']);
    expect((await request(http()).get(`${API}/branch-bookings/context`).set(mayNot).expect(200)).body.canTakePayment).toBe(false);
    await request(http()).get(`${API}/branch-bookings/customer/wallet`).query({ phone: customer.phone }).set(mayNot).expect(403);
  });

  it('pays a stay from ordinary money only, and gives it back on cancellation', async () => {
    const stay = (phone: string, extra: object) => {
      const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      return request(http()).post(`${API}/admin/stays`).set(admin.auth).send({ branchId, hotelId, checkIn: day(5), checkOut: day(7), guests: 1, customer: details(phone), guestList: [{ fullName: 'عبدالله العتيبي', gender: 'MALE' }], ...extra });
    };
    const gift = await customerWith(0, 900);
    await stay(gift.phone, { walletAmount: 100 }).expect(409);
    const customer = await customerWith(900, 50);
    const res = await stay(customer.phone, { walletAmount: 100, payments: [{ method: 'NETWORK', amount: 60 }] }).expect(201);
    expect(res.body.paid).toBe(160);
    expect(await balance(customer.id)).toEqual([850, 50]);
    const row = await prisma.stayBooking.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.paymentStatus).toBe('PARTIAL');
    await request(http()).post(`${API}/admin/stays/${res.body.id}/cancel`).set(admin.auth).send({ refundAmount: 160 }).expect((r) => expect([200, 201]).toContain(r.status));
    expect(await balance(customer.id)).toEqual([950, 50]);
  });
});
