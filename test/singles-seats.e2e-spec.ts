import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { PrismaService } from '../src/common/services/prisma.service';
import { API, createStaff, createTestApp, loginPassenger, loginStaff, resetDatabase, tripPayload } from './helpers';

describe('Singles seats set on the bus (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: () => any;
  let admin: any;
  let plate = 0;

  const createBus = async (from: number, to: number, extra: object = {}) =>
    (await request(http()).post(`${API}/buses`).set(admin.auth).send({ plateNumber: `ع ز ${++plate}`, model: 'VIP', singlesFromSeat: from, singlesToSeat: to, ...extra }).expect(201)).body;
  const createTrip = async (overrides = {}) =>
    (await request(http()).post(`${API}/trips`).set(admin.auth).send(tripPayload(overrides)).expect(201)).body;
  /** One seat books one traveller; several seats book that many travellers together. */
  const bookReq = (user: any, tripId: string, seat: string | string[], category = 'SINGLES', gender?: 'MALE' | 'FEMALE') => {
    const seats = Array.isArray(seat) ? seat : [seat];
    return request(http()).post(`${API}/bookings`).set(user.auth)
      .send({ paymentMethod: 'mada', category, legs: [{ tripId, seats }], passengers: seats.map((_, i) => ({ fullName: `راكب ${i + 1}`, ...(gender ? { gender } : {}) })) });
  };
  const hold = (user: any, tripId: string, seats: string[], category?: string) =>
    request(http()).post(`${API}/bookings/holds`).set(user.auth).send({ tripId, seats, ...(category ? { category } : {}) });
  const seatMap = async (user: any, tripId: string) => (await request(http()).get(`${API}/bookings/seat-map/${tripId}`).set(user.auth).expect(200)).body;
  const assign = (tripId: string, busId: string) => request(http()).put(`${API}/trips/${tripId}`).set(admin.auth).send({ busId });
  const settings = (body: object) => request(http()).put(`${API}/settings`).set(admin.auth).send(body);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    http = () => app.getHttpServer();
    await resetDatabase(prisma);
    admin = await loginStaff(app, (await createStaff(prisma, 'ADMIN')).phone);
  });

  afterAll(async () => {
    await app.close();
  });

  it('checks the range against the fixed plan when a bus is saved', async () => {
    const bus = await createBus(25, 44);
    expect(bus).toMatchObject({ singlesFromSeat: 25, singlesToSeat: 44 });
    const send = (body: object) => request(http()).post(`${API}/buses`).set(admin.auth).send({ plateNumber: `ع ز ${++plate}`, model: 'VIP', ...body });
    await send({ singlesFromSeat: 30, singlesToSeat: 20 }).expect(400);
    await send({ singlesFromSeat: 0, singlesToSeat: 20 }).expect(400);
    await send({ singlesFromSeat: 25, singlesToSeat: 50 }).expect(400);
    await request(http()).put(`${API}/buses/${bus.id}`).set(admin.auth).send({ singlesFromSeat: 45 }).expect(400);
  });

  it('holds singles inside both ends of the range, and lets families sit anywhere', async () => {
    const bus = await createBus(25, 44);
    const trip = await createTrip({ busId: bus.id });
    const user = await loginPassenger(app);
    await bookReq(user, trip.id, '24').expect(400);
    await bookReq(user, trip.id, '45').expect(400);
    await bookReq(user, trip.id, '25').expect(201);
    await bookReq(user, trip.id, '44').expect(201);
    await bookReq(user, trip.id, ['1', '2'], 'FAMILY').expect(201);
    await bookReq(user, trip.id, ['48', '49'], 'FAMILY').expect(201);
    await bookReq(user, trip.id, ['30', '31'], 'FAMILY').expect(201);
    expect(await seatMap(user, trip.id)).toMatchObject({ singlesFromSeat: 25, singlesToSeat: 44 });

    await request(http()).post(`${API}/bookings/holds`).set(user.auth).send({ tripId: trip.id, seats: ['46'], category: 'SINGLES' }).expect(400);
  });

  it('opens the family seats to singles once their section is full and the bus is booked to the percent', async () => {
    const trip = await createTrip({ busId: (await createBus(48, 49)).id, singlesOverflowPercent: 8 });
    const user = await loginPassenger(app);
    await bookReq(user, trip.id, '3').expect(400);
    await bookReq(user, trip.id, ['48', '49']).expect(201);
    // The section is full, but 2 of 49 seats are 4%.
    expect((await bookReq(user, trip.id, '3').expect(400)).body.message).toContain('8%');
    await bookReq(user, trip.id, ['10', '11'], 'FAMILY').expect(201);
    await bookReq(user, trip.id, '3').expect(201);
  });

  it('follows the settings until a bus is assigned, then the bus', async () => {
    const trip = await createTrip();
    const user = await loginPassenger(app);
    expect(await seatMap(user, trip.id)).toMatchObject({ singlesFromSeat: 26, singlesToSeat: 49 });
    await bookReq(user, trip.id, '30').expect(201);

    const bus = await createBus(25, 44);
    await assign(trip.id, bus.id).expect(200);
    expect(await seatMap(user, trip.id)).toMatchObject({ singlesFromSeat: 25, singlesToSeat: 44 });
    await bookReq(user, trip.id, '25').expect(201);
    await bookReq(user, trip.id, '49').expect(400);
  });

  it('lets a bus through over a singles passenger outside its range, who keeps the seat, but not a later range edit until they are moved', async () => {
    const trip = await createTrip();
    const user = await loginPassenger(app);
    const booking = (await bookReq(user, trip.id, '48').expect(201)).body.bookings[0];

    const bus = await createBus(25, 44);
    await assign(trip.id, bus.id).expect(200);
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } })).busId).toBe(bus.id);
    expect((await prisma.bookingPassenger.findFirstOrThrow({ where: { bookingId: booking.id } })).seatNumber).toBe('48');
    const editRange = () => request(http()).put(`${API}/buses/${bus.id}`).set(admin.auth).send({ singlesFromSeat: 25, singlesToSeat: 43 });
    const refused = await editRange().expect(409);
    expect(refused.body.message).toContain('48');
    expect(refused.body.message).toContain(trip.tripCode);

    const passenger = booking.passengers[0];
    await request(http()).post(`${API}/bookings/admin/${booking.id}/passengers/${passenger.id}/seat`).set(admin.auth)
      .send({ seatNumber: '30', reason: 'نقل لنطاق الباص', expectedUpdatedAt: (await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).updatedAt })
      .expect((res) => expect(res.status).toBeLessThan(300));
    await editRange().expect(200);
  });

  it('lets a bus through when its families stay outside its singles range', async () => {
    const trip = await createTrip();
    await bookReq(await loginPassenger(app), trip.id, ['2', '3'], 'FAMILY').expect(201);
    await assign(trip.id, (await createBus(25, 44)).id).expect(200);
  });

  it('refuses editing a bus range under a singles passenger on its open trips', async () => {
    const bus = await createBus(25, 44);
    const trip = await createTrip({ busId: bus.id });
    await bookReq(await loginPassenger(app), trip.id, '40').expect(201);
    const edit = (body: object) => request(http()).put(`${API}/buses/${bus.id}`).set(admin.auth).send(body);
    // The range is sent whole: both ends, or both empty to follow the vehicle type.
    await edit({ singlesToSeat: 42 }).expect(400);
    expect((await edit({ singlesFromSeat: 25, singlesToSeat: 35 }).expect(409)).body.message).toContain('40');
    await edit({ singlesFromSeat: 25, singlesToSeat: 42 }).expect(200);
  });

  it('checks the settings range too, against trips with no bus yet', async () => {
    await settings({ defaultSinglesFromSeat: 40, defaultSinglesToSeat: 30 }).expect(400);
    await settings({ defaultSinglesToSeat: 50 }).expect(400);

    const trip = await createTrip();
    const booking = (await bookReq(await loginPassenger(app), trip.id, '27').expect(201)).body.bookings[0];
    await settings({ defaultSinglesFromSeat: 28 }).expect(409);
    await request(http()).post(`${API}/bookings/${booking.id}/admin-cancel`).set(admin.auth).send({ note: 'قرار' }).expect(201);
    await settings({ defaultSinglesFromSeat: 28 }).expect((res) => expect(res.status).toBeLessThan(300));

    // A later bus-less trip reads the saved settings.
    const user = await loginPassenger(app);
    expect(await seatMap(user, (await createTrip()).id)).toMatchObject({ singlesFromSeat: 28, singlesToSeat: 49 });
    await settings({ defaultSinglesFromSeat: 26 }).expect((res) => expect(res.status).toBeLessThan(300));
  });

  it('gives the reverse the new bus of the outbound as well, its singles keeping their seats', async () => {
    const departure = Date.now() + 90 * 86_400_000;
    const trip = await createTrip({
      departureTime: new Date(departure).toISOString(),
      arrivalTime: new Date(departure + 5 * 3_600_000).toISOString(),
      direction: 'ONE_WAY',
      reverseEnabled: true,
      reverseOpenPercent: 1,
      reverseDepartureAt: new Date(departure + 8 * 3_600_000).toISOString(),
      reversePrice: 90,
    });
    await bookReq(await loginPassenger(app), trip.id, '30').expect(201);
    // Publishing the trip opened its way back.
    const reverse = await prisma.trip.findFirstOrThrow({ where: { reverseOfTripId: trip.id } });
    const seated = (await bookReq(await loginPassenger(app), reverse.id, '48').expect(201)).body.bookings[0];

    const bus = await createBus(25, 44);
    await assign(trip.id, bus.id).expect(200);
    const both = await prisma.trip.findMany({ where: { id: { in: [trip.id, reverse.id] } } });
    expect(both.map((row) => row.busId)).toEqual([bus.id, bus.id]);
    expect((await prisma.bookingPassenger.findFirstOrThrow({ where: { bookingId: seated.id } })).seatNumber).toBe('48');
    await bookReq(await loginPassenger(app), reverse.id, '49').expect(400);
  });

  it('lets families take the singles seats too, on holds and bookings', async () => {
    const trip = await createTrip({ busId: (await createBus(26, 49)).id });
    const user = await loginPassenger(app);
    await bookReq(user, trip.id, ['30', '31'], 'FAMILY').expect(201);
    // Left out, the category is FAMILY.
    await hold(user, trip.id, ['27', '28']).expect(201);
    await hold(user, trip.id, ['3', '4']).expect(201);
    await bookReq(user, trip.id, ['3', '4'], 'FAMILY').expect(201);
  });

  it('seats a booking with a woman with the families and men alone with the individuals, on a bus and on a trip with no bus', async () => {
    const bus = await createBus(26, 49);
    const user = await loginPassenger(app);
    for (const trip of [await createTrip({ busId: bus.id }), await createTrip()]) {
      // A hold does not know the travellers yet; the booking checks them.
      await hold(user, trip.id, ['5'], 'FAMILY').expect(201);
      await bookReq(user, trip.id, '5', 'FAMILY', 'FEMALE').expect(201);
      expect((await bookReq(user, trip.id, '7', 'FAMILY', 'MALE').expect(400)).body.message).toContain('حجز أفراد');
      expect((await bookReq(user, trip.id, ['30', '31'], 'SINGLES', 'FEMALE').expect(400)).body.message).toContain('حجز عائلات');
      // A booking with a woman sits anywhere, inside the singles range too.
      await bookReq(user, trip.id, '32', 'FAMILY', 'FEMALE').expect(201);
      await bookReq(user, trip.id, '35', 'SINGLES', 'MALE').expect(201);
    }
  });

  it('keeps a woman travelling alone with the families even on a bus set to singles only', async () => {
    const bus = await createBus(26, 49, { soloTravelerPolicy: 'SINGLES_ONLY' });
    const trip = await createTrip({ busId: bus.id });
    const user = await loginPassenger(app);
    await bookReq(user, trip.id, '6', 'FAMILY', 'FEMALE').expect(201);
    await bookReq(user, trip.id, '27', 'SINGLES', 'FEMALE').expect(400);
  });

  it('books two travellers as a family in the family section', async () => {
    const trip = await createTrip({ busId: (await createBus(26, 49)).id });
    const booking = (await bookReq(await loginPassenger(app), trip.id, ['10', '11'], 'FAMILY').expect(201)).body.bookings[0];
    expect(booking.passengers.map((p: any) => p.seatNumber).sort()).toEqual(['10', '11']);
  });

  it('lets a bus range grow over a seated family on its open trips, since families sit anywhere', async () => {
    const bus = await createBus(26, 49);
    const trip = await createTrip({ busId: bus.id });
    await bookReq(await loginPassenger(app), trip.id, ['20', '21'], 'FAMILY').expect(201);
    await request(http()).put(`${API}/buses/${bus.id}`).set(admin.auth).send({ singlesFromSeat: 20, singlesToSeat: 49 }).expect(200);
    expect(await seatMap(await loginPassenger(app), trip.id)).toMatchObject({ singlesFromSeat: 20, singlesToSeat: 49 });
  });
});
