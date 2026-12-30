import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { PrismaService } from '../src/common/services/prisma.service';
import { API, createStaff, createTestApp, loginBranchStaff, loginPassenger, loginStaff, openBoarding, resetDatabase, tripPayload } from './helpers';

/** The JWT's claims, without checking its signature (the voice server checks it). */
const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

describe('Radio (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: () => any;
  let admin: any;

  const rooms = (body: any) => body.channels.map((channel: any) => channel.room);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    http = () => app.getHttpServer();
    await resetDatabase(prisma);
    // Wiping the branches takes the channels with them; the migration's emergency channel comes back here.
    await prisma.radioChannel.deleteMany();
    await prisma.radioChannel.create({ data: { id: 'radio-emergency', name: 'طوارئ', kind: 'EMERGENCY', sortOrder: -100 } });
    admin = await loginStaff(app, (await createStaff(prisma, 'ADMIN')).phone);
  });

  afterAll(async () => {
    await app.close();
  });

  const supervisor = async () => {
    const user = await createStaff(prisma, 'STAFF', undefined, 'rank-supervisor');
    return { user, session: await loginStaff(app, user.phone) };
  };

  it('keeps passengers out', async () => {
    const passenger = await loginPassenger(app);
    await request(http()).get(`${API}/radio/channels`).set(passenger.auth).expect(403);
    // With no voice server the token answers 503 to everyone; configured, as on the live server, it is the passenger who is refused.
    process.env.LIVEKIT_URL = 'wss://radio.example.test';
    process.env.LIVEKIT_API_KEY = 'test-key';
    process.env.LIVEKIT_API_SECRET = 'test-secret-that-is-long-enough-for-hmac';
    try {
      await request(http()).post(`${API}/radio/rooms/ch-radio-emergency/token`).set(passenger.auth).expect(403);
    } finally {
      delete process.env.LIVEKIT_URL;
      delete process.env.LIVEKIT_API_KEY;
      delete process.env.LIVEKIT_API_SECRET;
    }
  });

  it('gives the emergency channel to radio users, and nothing to employees without the radio', async () => {
    const { session } = await supervisor();
    const crew = await request(http()).get(`${API}/radio/channels`).set(session.auth).expect(200);
    expect(rooms(crew.body)).toContain('ch-radio-emergency');

    // The seeded operations rank holds radio.use now, so this employee's rank is made without it.
    const office = await loginBranchStaff(app, prisma, { permissions: ['cashier:trips.view', 'team:trips.view'] });
    const none = await request(http()).get(`${API}/radio/channels`).set(office.auth).expect(200);
    expect(rooms(none.body)).not.toContain('ch-radio-emergency');
    await request(http()).get(`${API}/radio/rooms/ch-radio-emergency/log`).set(office.auth).expect(403);
  });

  it('opens a channel by permission and branch, and an admin-only channel by name', async () => {
    const byPermission = (await request(http()).post(`${API}/radio/admin/channels`).set(admin.auth).send({ name: 'غرفة العمليات', permissions: ['crew.trips'] }).expect(201)).body;
    const adminOnly = (await request(http()).post(`${API}/radio/admin/channels`).set(admin.auth).send({ name: 'الإدارة', adminOnly: true, permissions: ['crew.trips'] }).expect(201)).body;
    const { user, session } = await supervisor();

    let list = await request(http()).get(`${API}/radio/channels`).set(session.auth).expect(200);
    expect(rooms(list.body)).toContain(`ch-${byPermission.id}`);
    expect(rooms(list.body)).not.toContain(`ch-${adminOnly.id}`);

    // Invited: waits for the answer, then hears the channel.
    await request(http()).post(`${API}/radio/admin/channels/${adminOnly.id}/members`).set(admin.auth).send({ userId: user.id, invite: true }).expect(201);
    list = await request(http()).get(`${API}/radio/channels`).set(session.auth).expect(200);
    expect(rooms(list.body)).not.toContain(`ch-${adminOnly.id}`);
    expect(list.body.invites).toHaveLength(1);
    await request(http()).post(`${API}/radio/invites/${list.body.invites[0].id}/accept`).set(session.auth).expect(201);
    list = await request(http()).get(`${API}/radio/channels`).set(session.auth).expect(200);
    expect(rooms(list.body)).toContain(`ch-${adminOnly.id}`);

    // Limited to another branch: gone, unless added by name.
    const branch = await prisma.branch.create({ data: { name: 'فرع ينبع' } });
    await request(http()).patch(`${API}/radio/admin/channels/${byPermission.id}`).set(admin.auth).send({ branchId: branch.id }).expect(200);
    list = await request(http()).get(`${API}/radio/channels`).set(session.auth).expect(200);
    expect(rooms(list.body)).not.toContain(`ch-${byPermission.id}`);
  });

  it('hands out tokens that only talk where talking is allowed', async () => {
    const listenOnly = (await request(http()).post(`${API}/radio/admin/channels`).set(admin.auth).send({ name: 'تعليمات', listenOnly: true }).expect(201)).body;
    const { session } = await supervisor();

    await request(http()).post(`${API}/radio/rooms/ch-${listenOnly.id}/token`).set(session.auth).expect(503);

    process.env.LIVEKIT_URL = 'wss://radio.example.test';
    process.env.LIVEKIT_API_KEY = 'test-key';
    process.env.LIVEKIT_API_SECRET = 'test-secret-that-is-long-enough-for-hmac';
    const token = await request(http()).post(`${API}/radio/rooms/ch-${listenOnly.id}/token`).set(session.auth).expect(201);
    expect(token.body).toMatchObject({ url: 'wss://radio.example.test', canTalk: false });
    expect(claims(token.body.token).video).toMatchObject({ room: `ch-${listenOnly.id}`, roomJoin: true, canPublish: false, canSubscribe: true });

    const emergency = await request(http()).post(`${API}/radio/rooms/ch-radio-emergency/token`).set(session.auth).expect(201);
    expect(claims(emergency.body.token).video).toMatchObject({ canPublish: true });
    // The later tests edit channels; without a voice server configured nothing tries to reach one.
    delete process.env.LIVEKIT_URL;
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
  });

  it("gives a running trip's channel to its crew only", async () => {
    const trip = (await request(http()).post(`${API}/trips`).set(admin.auth).send(tripPayload()).expect(201)).body;
    await openBoarding(prisma, trip.id);
    const { user, session } = await supervisor();
    await prisma.tripSupervisor.create({ data: { tripId: trip.id, userId: user.id, isPrimary: true } });

    const list = await request(http()).get(`${API}/radio/channels`).set(session.auth).expect(200);
    expect(rooms(list.body)[0]).toBe(`trip-${trip.id}`);

    const other = await supervisor();
    const theirs = await request(http()).get(`${API}/radio/channels`).set(other.session.auth).expect(200);
    expect(rooms(theirs.body)).not.toContain(`trip-${trip.id}`);
    await request(http()).get(`${API}/radio/rooms/trip-${trip.id}/log`).set(other.session.auth).expect(403);
    await request(http()).get(`${API}/radio/rooms/trip-${trip.id}/log`).set(session.auth).expect(200);
  });

  it('serves a recording only to those who hear its channel', async () => {
    const channel = (await request(http()).post(`${API}/radio/admin/channels`).set(admin.auth).send({ name: 'خاصة', adminOnly: true }).expect(201)).body;
    const transmission = await prisma.radioTransmission.create({
      data: { room: `ch-${channel.id}`, channelId: channel.id, speakerId: 'x', speakerName: 'مدير الفرع', startedAt: new Date(), durationMs: 1200, audio: { create: { mimeType: 'audio/wav', size: 4, data: Buffer.from('RIFF') } } },
    });
    const { session } = await supervisor();
    await request(http()).get(`${API}/radio/transmissions/${transmission.id}/audio`).set(session.auth).expect(403);
    const audio = await request(http()).get(`${API}/radio/transmissions/${transmission.id}/audio`).set(admin.auth).expect(200);
    expect(audio.headers['content-type']).toContain('audio/wav');

    const log = await request(http()).get(`${API}/radio/rooms/ch-${channel.id}/log`).set(admin.auth).expect(200);
    expect(log.body[0]).toMatchObject({ speakerName: 'مدير الفرع', durationMs: 1200, hasAudio: true });
  });

  it('never narrows or deletes the emergency channel', async () => {
    await request(http()).patch(`${API}/radio/admin/channels/radio-emergency`).set(admin.auth).send({ adminOnly: true, isActive: false, name: 'الطوارئ' }).expect(200);
    const channel = await prisma.radioChannel.findUnique({ where: { id: 'radio-emergency' } });
    expect(channel).toMatchObject({ name: 'الطوارئ', adminOnly: false, isActive: true });
    await request(http()).delete(`${API}/radio/admin/channels/radio-emergency`).set(admin.auth).expect(400);
  });
});
