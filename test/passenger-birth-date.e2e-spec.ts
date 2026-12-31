import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { PrismaService } from '../src/common/services/prisma.service';
import { API, createStaff, createTestApp, loginStaff, nextPhone, openCashierBox, resetDatabase, tripPayload, validIqama } from './helpers';

/** A traveller's birth date: optional everywhere, kept with the passenger, and carried wherever their details go. */
describe("A passenger's birth date", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: any;
  let clerk: any;
  let branchId: string;
  let trip: any;
  let seat = 25;
  let ids = 7_000;
  const http = () => app.getHttpServer();

  const body = (passengers: object[], customer: object = {}) => ({
    kind: 'TRANSPORT_OUTBOUND',
    category: 'SINGLES',
    legs: [{ leg: 'OUTBOUND', tripId: trip.id, seats: passengers.map(() => String(++seat)) }],
    customer: { name: 'عبدالله العتيبي', phone: nextPhone(), nationality: 'مصري', gender: 'MALE', idType: 'IQAMA', idNumber: validIqama(++ids), ...customer },
    passengers: passengers.map((extra) => ({ fullName: 'عبدالله العتيبي', nationalId: validIqama(++ids), gender: 'MALE', ...extra })),
  });
  const book = (data: object, status = 201) => request(http()).post(`${API}/branch-bookings`).set(clerk.auth).send(data).expect(status);
  const birthDays = async (bookingId: string) =>
    (await prisma.bookingPassenger.findMany({ where: { bookingId }, orderBy: { position: 'asc' } })).map((row) => row.birthDate?.toISOString().slice(0, 10) ?? null);
  const seen = async (id: string) => (await request(http()).get(`${API}/bookings/admin/${id}`).set(admin.auth).expect(200)).body;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await resetDatabase(prisma);
    admin = await loginStaff(app, (await createStaff(prisma, 'ADMIN')).phone);
    branchId = (await request(http()).post(`${API}/branches`).set(admin.auth).send({ name: 'فرع ينبع', code: 'ynb', city: 'ينبع', phone: '0500000000' }).expect(201)).body.id;
    const user = await createStaff(prisma, 'STAFF', nextPhone(), 'rank-branch-clerk');
    await prisma.user.update({ where: { id: user.id }, data: { branchId } });
    clerk = await loginStaff(app, user.phone);
    trip = (await request(http()).post(`${API}/trips`).set(admin.auth).send(tripPayload({ price: 110 })).expect(201)).body;
    await request(http()).post(`${API}/cash/branches/${branchId}/sessions`).set(admin.auth).send({ openingBalance: 0 }).expect(201);
    await openCashierBox(app, admin.auth, branchId, user.id);
  }, 60_000);

  afterAll(async () => {
    await resetDatabase(prisma);
    await app.close();
  });

  it('is saved for each traveller who has one, and shows in the booking', async () => {
    const data = body([{ birthDate: '1985-03-14' }, {}, { birthDate: '2020-01-01' }]);
    const id = (await book(data)).body.legs[0].id;
    expect(await birthDays(id)).toEqual(['1985-03-14', null, '2020-01-01']);
    expect((await seen(id)).passengers.map((row: any) => row.birthDate?.slice(0, 10) ?? null).sort()).toEqual(['1985-03-14', '2020-01-01', null].sort());
  });

  it('is never required, and the customer’s own is the first traveller’s and stays on their account', async () => {
    expect(await birthDays((await book(body([{}]))).body.legs[0].id)).toEqual([null]);
    const data = body([{}], { birthDate: '1990-12-31' });
    expect(await birthDays((await book(data)).body.legs[0].id)).toEqual(['1990-12-31']);
    const found = await request(http()).get(`${API}/branch-bookings/customer`).query({ phone: data.customer.phone }).set(clerk.auth).expect(200);
    expect(JSON.stringify(found.body)).toContain('1990-12-31');
  });

  it('refuses a day that does not exist or has not come', async () => {
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    for (const birthDate of ['1985-02-31', '14/03/1985', tomorrow, '1850-01-01']) await book(body([{ birthDate }]), 400);
  });

  it('comes back with the traveller’s document the next time', async () => {
    const nationalId = '2034567897';
    await book(body([{}, { nationalId, birthDate: '1985-03-14' }]));
    const read = await request(http()).post(`${API}/branch-bookings/document`).set(clerk.auth).send({ code: nationalId }).expect(200);
    expect(read.body).toMatchObject({ known: true, birthDate: '1985-03-14' });
  });

  it('can be corrected and cleared on the booking, with the change in its log', async () => {
    const id = (await book(body([{ birthDate: '1985-03-14' }]))).body.legs[0].id;
    const patch = async (changes: object, status = 200) => {
      const now = await seen(id);
      return request(http()).patch(`${API}/bookings/admin/${id}/passengers/${now.passengers[0].id}`).set(admin.auth).send({ reason: 'تصحيح', expectedUpdatedAt: now.updatedAt, ...changes }).expect(status);
    };
    await patch({ birthDate: '1985-03-14' }, 400);
    await patch({ birthDate: '1986-04-15' });
    expect(await birthDays(id)).toEqual(['1986-04-15']);
    const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: id, action: 'PASSENGER_UPDATED' } });
    expect([(event.before as any).birthDate, (event.after as any).birthDate]).toEqual(['1985-03-14', '1986-04-15']);
    await patch({ notes: 'كرسي متحرك' });
    expect(await birthDays(id)).toEqual(['1986-04-15']);
    await patch({ birthDate: null });
    expect(await birthDays(id)).toEqual([null]);
  });

  it('is offered again when the booking is edited, and kept in the new one', async () => {
    const data = body([{ birthDate: '1985-03-14' }]);
    const id = (await book(data)).body.legs[0].id;
    const source = await request(http()).get(`${API}/branch-bookings/edit/${id}`).set(admin.auth).expect(200);
    expect(source.body.passengers[0].birthDate).toBe('1985-03-14');
    const edited = await request(http())
      .post(`${API}/branch-bookings/edit/${id}`)
      .set(admin.auth)
      .send({ ...data, branchId, legs: [{ leg: 'OUTBOUND', tripId: trip.id, seats: [String(++seat)] }], reason: 'تعديل' });
    expect(edited.status).toBe(201);
    expect(await birthDays(edited.body.legs[0].id)).toEqual(['1985-03-14']);
  });

  it('is kept for travellers added later, and for hotel guests', async () => {
    const id = (await book(body([{}]))).body.legs[0].id;
    const { updatedAt } = await seen(id);
    await request(http())
      .post(`${API}/bookings/admin/${id}/passengers/additions`)
      .set(admin.auth)
      .send({ passengers: [{ fullName: 'سالم أحمد', gender: 'MALE', birthDate: '2001-05-06' }], expectedUpdatedAt: updatedAt })
      .expect((res) => expect([res.status, res.status < 300 ? '' : res.body]).toEqual([201, '']));
    expect(await birthDays(id)).toEqual([null, '2001-05-06']);

    const hotel = await prisma.hotel.create({
      data: { name: 'فندق إيلاف المشاعر', city: 'مكة المكرمة', nightlyRate: 200, bedPrice: 80, privateRoomPrice: 250, housingPriceMode: 'INCLUDED_IN_BASE', housingPricePeriod: 'PER_NIGHT' },
    });
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const stay = await request(http())
      .post(`${API}/admin/stays`)
      .set(admin.auth)
      .send({ branchId, hotelId: hotel.id, checkIn: day(5), checkOut: day(7), guests: 1, customer: body([{}]).customer, guestList: [{ fullName: 'عبدالله العتيبي', gender: 'MALE', birthDate: '1985-03-14' }] })
      .expect((res) => expect([res.status, res.status < 300 ? '' : res.body]).toEqual([201, '']));
    expect(((await prisma.stayBooking.findUniqueOrThrow({ where: { id: stay.body.id } })).guestList as any[])[0].birthDate).toBe('1985-03-14');
  });
});
