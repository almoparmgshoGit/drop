import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { PrismaService } from '../src/common/services/prisma.service';
import { returnTwinCode } from '../src/common/utils/linked-return.util';
import { TripsService } from '../src/modules/trips/trips.service';
import { API, createStaff, createTestApp, loginPassenger, loginStaff, resetDatabase, tripPayload } from './helpers';

describe('Housing prices chosen by the admin', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: () => any;
  let admin: { auth: Record<string, string> };
  let customer: { auth: Record<string, string> };
  let hotelCounter = 0;

  const createHotel = async (overrides = {}) =>
    (await request(http()).post(`${API}/hotels`).set(admin.auth).send({ name: `فندق ${++hotelCounter}`, city: 'مكة', ...overrides }).expect(201)).body;

  const createTrip = async (hotel: any, overrides = {}) =>
    (
      await request(http())
        .post(`${API}/trips`)
        .set(admin.auth)
        .send(tripPayload({ bookingType: 'WITH_HOTEL', price: 200, accommodation: { name: hotel.name, nights: 3, hotelId: hotel.id }, ...overrides }))
        .expect(201)
    ).body;

  const quote = async (trip: any, seats: string[], roomChoice?: string) =>
    (await request(http()).post(`${API}/bookings/quote`).set(customer.auth).send({ legs: [{ tripId: trip.id, seats, roomChoice }] }).expect(201)).body;

  const FIVE = ['1', '2', '3', '4', '5'];
  const ADDED = { housingPriceMode: 'ADDED_TO_BASE', housingPrice: 100, privateRoomPrice: 300, privateRoomCapacity: 4 };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    http = () => app.getHttpServer();
    await resetDatabase(prisma);
    admin = await loginStaff(app, (await createStaff(prisma, 'ADMIN')).phone);
    // Fixed packages are hidden from customers by default (appShowFixedPackages); these tests sell them in the app.
    await prisma.setting.upsert({ where: { key: 'appShowFixedPackages' }, create: { key: 'appShowFixedPackages', value: 'true' }, update: { value: 'true' } });
    customer = await loginPassenger(app);
  });

  afterAll(async () => {
    await app.close();
  });

  it('adds the bed price per person to the base price', async () => {
    const trip = await createTrip(await createHotel(), ADDED);
    const body = await quote(trip, ['1', '2'], 'SHARED');
    expect(body.legs[0].seatsSubtotal).toBe(400);
    expect(body.legs[0].housingAmount).toBe(200);
    expect(body.subtotal).toBe(600);
  });

  it('prices a private room once per booking by the night, however many companions share it', async () => {
    const trip = await createTrip(await createHotel(), ADDED);
    expect((await quote(trip, ['1', '2'], 'PRIVATE')).legs[0].housingAmount).toBe(900);
    const five = await quote(trip, FIVE, 'PRIVATE');
    expect(five.legs[0].housingAmount).toBe(900);
    expect(five.subtotal).toBe(1900);
  });

  it('ignores an old per-person or per-room setting', async () => {
    const perPerson = await createTrip(await createHotel(), { ...ADDED, privateRoomPriceBasis: 'PER_PERSON' });
    expect((await quote(perPerson, FIVE, 'PRIVATE')).legs[0].housingAmount).toBe(900);
    const perRoom = await createTrip(await createHotel(), { ...ADDED, privateRoomPriceBasis: 'PER_ROOM', privateRoomCapacity: 2 });
    expect((await quote(perRoom, FIVE, 'PRIVATE')).legs[0].housingAmount).toBe(900);
  });

  it('tells a group larger than one private room so, and charges each extra room at one room’s price', async () => {
    const trip = await createTrip(await createHotel(), ADDED);
    const told = await quote(trip, FIVE);
    expect(told.legs[0].housing).toMatchObject({ privateRoomCapacity: 4, privateRoomsNeeded: 2, privateRoomAmount: 900 });
    // One room for the five stays the customer's choice, at one room's price.
    expect((await quote(trip, FIVE, 'PRIVATE')).legs[0].housingAmount).toBe(900);
    const send = (privateRooms: number) => request(http()).post(`${API}/bookings/quote`).set(customer.auth).send({ legs: [{ tripId: trip.id, seats: FIVE, roomChoice: 'PRIVATE', privateRooms }] });
    const two = (await send(2).expect(201)).body;
    expect(two.legs[0].housingAmount).toBe(1800);
    expect(two.legs[0].housing.privateRooms).toBe(2);
    await send(6).expect(400);
  });

  it('multiplies by the trip nights when priced per night', async () => {
    const trip = await createTrip(await createHotel(), { ...ADDED, housingPricePeriod: 'PER_NIGHT' });
    expect((await quote(trip, ['1', '2'], 'SHARED')).legs[0].housingAmount).toBe(600);
    expect((await quote(trip, ['1', '2'], 'PRIVATE')).legs[0].housingAmount).toBe(900);
  });

  it('charges only a private room extra when housing is included in the base price', async () => {
    const trip = await createTrip(await createHotel(), { housingPriceMode: 'INCLUDED_IN_BASE', housingPrice: 40, privateRoomPrice: 150, privateRoomPriceBasis: 'PER_PERSON' });
    const shared = await quote(trip, ['1', '2'], 'SHARED');
    expect(shared.legs[0].housingAmount).toBe(0);
    expect(shared.subtotal).toBe(400);
    const privately = await quote(trip, ['1', '2'], 'PRIVATE');
    expect(privately.legs[0].housingAmount).toBe(450);
    expect(privately.subtotal).toBe(850);
  });

  it('keeps charging existing trips the seat price alone', async () => {
    const trip = await createTrip(await createHotel(), { housingPrice: 40 });
    expect((await quote(trip, ['1', '2'], 'PRIVATE')).subtotal).toBe(400);
  });

  it('tells the app what each room type costs before one is chosen', async () => {
    const trip = await createTrip(await createHotel(), ADDED);
    const body = await quote(trip, FIVE);
    expect(body.legs[0].housing.choice).toBeNull();
    expect(body.legs[0].housing.optionAmounts).toEqual({ SHARED: 500, PRIVATE: 900 });
    expect(body.subtotal).toBe(1000);
  });

  it('does not sell a room type left without a price when housing is added', async () => {
    const trip = await createTrip(await createHotel(), { housingPriceMode: 'ADDED_TO_BASE', housingPrice: 100 });
    const body = await quote(trip, ['1']);
    expect(body.legs[0].housing.options).toEqual(['SHARED']);
    expect(body.legs[0].housing.choice).toBe('SHARED');
    await request(http()).post(`${API}/bookings/quote`).set(customer.auth).send({ legs: [{ tripId: trip.id, seats: ['1'], roomChoice: 'PRIVATE' }] }).expect(400);
  });

  it('charges nothing more on a trip sold through an all-inclusive package, and its own prices when it is sold as an ordinary trip', async () => {
    const pkg = await prisma.package.create({ data: { name: 'باقة شاملة', price: 900, price2: 1800, price3: 2700, price4: 3600, nights: 3, status: 'PUBLISHED' } });
    const trip = await createTrip(await createHotel(), { ...ADDED, packageId: pkg.id });
    const legs = [{ tripId: trip.id, seats: ['1', '2'], roomChoice: 'PRIVATE' }];
    const body = (await request(http()).post(`${API}/bookings/quote`).set(customer.auth).send({ packageId: pkg.id, legs }).expect(201)).body;
    expect(body.legs[0].housingAmount).toBe(0);
    expect(body.subtotal).toBe(1800);

    const ordinary = await quote(trip, ['1', '2'], 'PRIVATE');
    expect(ordinary.legs[0].housingAmount).toBe(900);
    expect(ordinary.subtotal).toBe(1300);
  });

  it('saves the housing amount on the booking, and a later price change leaves it alone', async () => {
    const trip = await createTrip(await createHotel(), ADDED);
    const created = await request(http())
      .post(`${API}/bookings`)
      .set(customer.auth)
      // A family is given a private room, so the two who share are booked as singles.
      .send({ paymentMethod: 'mada', category: 'SINGLES', legs: [{ tripId: trip.id, seats: ['31', '32'], roomChoice: 'SHARED' }], passengers: [{ fullName: 'مسافر أول' }, { fullName: 'مسافر ثان' }] })
      .expect(201);
    const booking = created.body.bookings[0];
    expect(Number(booking.housingAmount)).toBe(200);
    expect(Number(booking.subtotal)).toBe(600);
    expect(Number(booking.totalPrice)).toBe(600);

    await request(http()).put(`${API}/trips/${trip.id}`).set(admin.auth).send({ housingPrice: 999 }).expect(200);
    const saved = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(Number(saved.housingAmount)).toBe(200);
  });

  it('puts a private room on the booking owner, and the companions carry their transport only', async () => {
    const trip = await createTrip(await createHotel(), ADDED);
    const created = await request(http())
      .post(`${API}/bookings`)
      .set(customer.auth)
      .send({ paymentMethod: 'mada', legs: [{ tripId: trip.id, seats: ['3', '1', '2'], roomChoice: 'PRIVATE' }], passengers: [{ fullName: 'صاحب الحجز' }, { fullName: 'مرافق أول' }, { fullName: 'مرافق ثان' }] })
      .expect(201);
    const booking = created.body.bookings[0];
    // 300 a night for the trip's three nights, once for the whole booking.
    expect(Number(booking.housingAmount)).toBe(900);
    expect(Number(booking.totalPrice)).toBe(1500);

    const inventory = (await request(http()).get(`${API}/manifests/${trip.id}/inventory`).set(admin.auth).expect(200)).body;
    const priceOf = (name: string) => inventory.rows.find((row: any) => row.fullName === name).price;
    expect(priceOf('صاحب الحجز')).toBe(1100);
    expect(priceOf('مرافق أول')).toBe(200);
    expect(priceOf('مرافق ثان')).toBe(200);

    const found = (await request(http()).get(`${API}/bookings/admin/search?q=${booking.bookingReference}`).set(admin.auth).expect(200)).body;
    expect(found.items.map((row: any) => [row.fullName, row.price])).toEqual([['صاحب الحجز', 1100], ['مرافق أول', 200], ['مرافق ثان', 200]]);
  });

  it('refuses a booking when housing is added but the trip has no hotel', async () => {
    const trip = await createTrip({ name: 'مكتوب يدويًا' }, { ...ADDED });
    await request(http()).post(`${API}/bookings/quote`).set(customer.auth).send({ legs: [{ tripId: trip.id, seats: ['1'], roomChoice: 'SHARED' }] }).expect(400);
  });

  describe('booking a housing trip without its housing', () => {
    const people = (n: number) => Array.from({ length: n }, (_, i) => ({ fullName: `مسافر ${i + 1}` }));
    // A quote takes no payment method; only the booking itself does.
    const send = (path: string, body: object) =>
      request(http()).post(`${API}/bookings${path}`).set(customer.auth).send(path === '/quote' ? body : { paymentMethod: 'mada', ...body });

    it('charges the seats alone when housing is added to the base price, and still shows what each room would cost', async () => {
      const trip = await createTrip(await createHotel(), ADDED);
      const body = (await send('/quote', { legs: [{ tripId: trip.id, seats: ['1', '2'], withoutHousing: true }] }).expect(201)).body;
      expect(body.legs[0].housingAmount).toBe(0);
      expect(body.subtotal).toBe(400);
      expect(body.legs[0].housing).toMatchObject({ canSkip: true, withoutHousing: true, choice: null, optionAmounts: { SHARED: 200, PRIVATE: 900 } });
      expect((await quote(trip, ['1', '2'])).legs[0].housing).toMatchObject({ canSkip: true, withoutHousing: false });
    });

    it('books it as transport with no room, so the rooming sheet leaves it out', async () => {
      const trip = await createTrip(await createHotel(), ADDED);
      const created = await send('', { legs: [{ tripId: trip.id, seats: ['1', '2'], withoutHousing: true }], passengers: people(2) }).expect(201);
      const booking = await prisma.booking.findUniqueOrThrow({ where: { id: created.body.bookings[0].id } });
      expect(Number(booking.housingAmount)).toBe(0);
      expect(Number(booking.totalPrice)).toBe(400);
      expect(booking.roomChoice).toBeNull();
      expect(booking.kind).toBe('TRANSPORT_OUTBOUND');
      expect(booking.leg).toBe('OUTBOUND');
    });

    it('still asks for a room type or no housing before booking', async () => {
      const trip = await createTrip(await createHotel(), ADDED);
      await send('', { category: 'SINGLES', legs: [{ tripId: trip.id, seats: ['31'] }], passengers: people(1) }).expect(400);
      await send('/quote', { legs: [{ tripId: trip.id, seats: ['1'], roomChoice: 'SHARED', withoutHousing: true }] }).expect(400);
    });

    it('leaves out only the trip whose hotel the customer skipped on a round trip', async () => {
      // A round trip comes back on the trip linked to its outbound: D001 → R001.
      const outbound = await createTrip(await createHotel(), ADDED);
      const inbound = await createTrip(await createHotel(), { ...ADDED, origin: 'مكة المكرمة', destination: 'ينبع' });
      await prisma.trip.update({ where: { id: inbound.id }, data: { tripCode: returnTwinCode(outbound.tripCode) } });
      // A traveller alone sits with the singles.
      const legs = [
        { tripId: outbound.id, seats: ['31'], roomChoice: 'SHARED' },
        { tripId: inbound.id, seats: ['31'], withoutHousing: true },
      ];
      const priced = (await send('/quote', { category: 'SINGLES', legs }).expect(201)).body;
      expect(priced.legs.map((leg: any) => leg.housingAmount)).toEqual([100, 0]);
      const created = await send('', { category: 'SINGLES', legs, passengers: people(1) }).expect(201);
      const rows = await prisma.booking.findMany({ where: { groupReference: created.body.groupReference }, orderBy: { tripId: 'asc' } });
      const byTrip = Object.fromEntries(rows.map((row) => [row.tripId, row]));
      expect(byTrip[outbound.id]).toMatchObject({ kind: 'PACKAGE_ROUND_STAY', leg: 'OUTBOUND', roomChoice: 'SHARED' });
      expect(byTrip[inbound.id]).toMatchObject({ kind: 'TRANSPORT_ROUND', leg: 'RETURN', roomChoice: null });
      expect(Number(byTrip[inbound.id].housingAmount)).toBe(0);
    });

    it('does not offer it where the price includes the stay or a package sells it whole', async () => {
      const included = await createTrip(await createHotel(), { housingPriceMode: 'INCLUDED_IN_BASE', housingPrice: 40, privateRoomPrice: 150, privateRoomPriceBasis: 'PER_PERSON' });
      expect((await quote(included, ['1'])).legs[0].housing.canSkip).toBe(false);
      await send('/quote', { legs: [{ tripId: included.id, seats: ['1'], withoutHousing: true }] }).expect(400);

      const pkg = await prisma.package.create({ data: { name: 'باقة كاملة', price: 900, price2: 1800, price3: 2700, price4: 3600, status: 'PUBLISHED' } });
      const packaged = await createTrip(await createHotel(), { ...ADDED, packageId: pkg.id });
      const asPackage = (await send('/quote', { packageId: pkg.id, legs: [{ tripId: packaged.id, seats: ['1'] }] }).expect(201)).body;
      expect(asPackage.legs[0].housing.canSkip).toBe(false);
      await send('/quote', { packageId: pkg.id, legs: [{ tripId: packaged.id, seats: ['1'], withoutHousing: true }] }).expect(400);
      // Outside the package the same trip is an ordinary one, whose hotel can be left out.
      expect((await quote(packaged, ['1'])).legs[0].housing.canSkip).toBe(true);
    });

    it('books a package the customer builds without its stay as plain transport', async () => {
      const hotel = await createHotel();
      const pkg = await prisma.package.create({
        data: { name: 'صمم باقتك', kind: 'CUSTOM', status: 'PUBLISHED', price: 0, price2: 0, price3: 0, price4: 0, origin: 'ينبع', destination: 'مكة المكرمة', hotelId: hotel.id, nightlyBedPrice: 50, nightlyRoomPrice: 200, minDepartureHour: 0 },
      });
      const outbound = await createTrip(hotel, { bookingType: 'TRANSPORT_ONLY', accommodation: undefined, price: 100 });
      const back = new Date(Date.parse(outbound.departureTime) + 2 * 24 * 60 * 60 * 1000);
      const inbound = await createTrip(hotel, {
        bookingType: 'TRANSPORT_ONLY',
        accommodation: undefined,
        price: 80,
        origin: 'مكة المكرمة',
        destination: 'ينبع',
        departureTime: back.toISOString(),
        arrivalTime: new Date(back.getTime() + 5 * 60 * 60 * 1000).toISOString(),
      });
      const legs = (stay: object) => [{ tripId: outbound.id, seats: ['1', '2'], ...stay }, { tripId: inbound.id, seats: ['1', '2'] }];

      // A built package has private rooms only: 200 a night for two nights.
      await send('/quote', { customPackageId: pkg.id, legs: legs({ roomChoice: 'SHARED' }) }).expect(400);
      const withStay = (await send('/quote', { customPackageId: pkg.id, legs: legs({ roomChoice: 'PRIVATE' }) }).expect(201)).body;
      expect(withStay.legs[0].housingAmount).toBe(400);
      const without = (await send('/quote', { customPackageId: pkg.id, legs: legs({ withoutHousing: true }) }).expect(201)).body;
      expect(without.legs[0].housingAmount).toBe(0);
      expect(without.subtotal).toBe(360);
      expect(without.legs[0].housing).toMatchObject({ canSkip: true, withoutHousing: true, choice: null, optionAmounts: { PRIVATE: 400 } });
      expect(without.legs[0].housing.optionAmounts).not.toHaveProperty('SHARED');

      const created = await send('', { customPackageId: pkg.id, legs: legs({ withoutHousing: true }), passengers: people(2) }).expect(201);
      const rows = await prisma.booking.findMany({ where: { groupReference: created.body.groupReference } });
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({ kind: 'TRANSPORT_ROUND', customPackageId: null, stayHotelId: null, roomChoice: null });
        expect(Number(row.housingAmount)).toBe(0);
      }
    });
  });

  it('shows customers the prices and a starting price, but never the raw settings', async () => {
    const trip = await createTrip(await createHotel(), { ...ADDED, housingPricePeriod: 'PER_NIGHT' });
    const { body } = await request(http()).get(`${API}/trips/${trip.id}`).set(customer.auth).expect(200);
    expect(body.pricePerSeat).toBe(200);
    expect(body.startingPrice).toBe(500);
    expect(body.housingOffer).toMatchObject({ addedToBase: true, bedPrice: 100, privateRoomPrice: 300, privateRoomCapacity: 4, period: 'PER_NIGHT' });
    expect(body.housingPrice).toBeUndefined();
    expect(body.housingPriceMode).toBeUndefined();
  });

  it('rejects prices that cannot be calculated', async () => {
    const hotel = await createHotel();
    const create = (overrides: object) =>
      request(http())
        .post(`${API}/trips`)
        .set(admin.auth)
        .send(tripPayload({ bookingType: 'WITH_HOTEL', accommodation: { name: hotel.name, nights: 1, hotelId: hotel.id }, ...overrides }));
    await create({ housingPriceMode: 'ADDED_TO_BASE' }).expect(400);
    // A private room is one price for the booking, so its capacity is optional: without one, a group is told it needs one room.
    const trip = (await create({ privateRoomPrice: 300 }).expect(201)).body;
    const five = await quote(trip, FIVE, 'PRIVATE');
    expect(five.legs[0]).toMatchObject({ housingAmount: 300, housing: { privateRoomsNeeded: 1 } });
    await request(http()).post(`${API}/hotels`).set(admin.auth).send({ name: 'بلا سعة', city: 'مكة', privateRoomPrice: 300 }).expect(201);
  });

  it('keeps hotel prices and details so a trip can copy them', async () => {
    const hotel = await createHotel({ bedPrice: 100, privateRoomPrice: 300, privateRoomCapacity: 4, housingPriceMode: 'ADDED_TO_BASE', housingPricePeriod: 'PER_NIGHT', features: ['قريب من الحرم', 'إفطار'] });
    expect(Number(hotel.bedPrice)).toBe(100);
    expect(hotel.features).toEqual(['إفطار', 'قريب من الحرم']);
    // Typed names become shared services, each with an icon guessed from its words.
    expect(hotel.services.find((service: { name: string }) => service.name === 'إفطار')).toMatchObject({ icon: 'Croissant' });
    const updated = await request(http()).patch(`${API}/hotels/${hotel.id}`).set(admin.auth).send({ bedPrice: null, privateRoomPriceBasis: 'PER_PERSON' }).expect(200);
    expect(updated.body.bedPrice).toBeNull();
    expect(updated.body.privateRoomPriceBasis).toBe('PER_PERSON');
  });

  it('copies the housing prices into next year\'s draft of a fixed trip', async () => {
    const trip = await createTrip(await createHotel(), { ...ADDED, housingPricePeriod: 'PER_NIGHT', scheduleType: 'FIXED', recurrenceCalendar: 'GREGORIAN' });
    await prisma.trip.update({ where: { id: trip.id }, data: { departureTime: new Date(Date.now() - 2 * 86400000), arrivalTime: new Date(Date.now() - 86400000) } });
    await app.get(TripsService).draftNextFixedTrips();
    const draft = await prisma.trip.findFirstOrThrow({ where: { tripStatus: 'DRAFT', scheduleType: 'FIXED' }, orderBy: { createdAt: 'desc' } });
    expect(draft.housingPriceMode).toBe('ADDED_TO_BASE');
    expect(Number(draft.privateRoomPrice)).toBe(300);
    expect(draft.privateRoomCapacity).toBe(4);
    expect(draft.housingPricePeriod).toBe('PER_NIGHT');
  });
});
