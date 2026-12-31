import { INestApplication } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as request from 'supertest';
import { PrismaService } from '../src/common/services/prisma.service';
import { API, createStaff, createTestApp, loginStaff, nextPhone, resetDatabase } from './helpers';

/** Made-up documents: the number and the passport belong to nobody. */
const IQAMA = '2034567897';
const PASSPORT_PHOTO = join(__dirname, 'fixtures', 'passport-fake.jpg');

describe("A traveller's details from their document", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let clerk: { Authorization: string };
  let marketer: { Authorization: string };

  const read = (auth: { Authorization: string }, code: string) => request(app.getHttpServer()).post(`${API}/branch-bookings/document`).set(auth).send({ code });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await resetDatabase(prisma);
    const branch = await prisma.branch.create({ data: { name: 'فرع المسح', city: 'ينبع' } });
    const staff = await createStaff(prisma, 'STAFF', nextPhone(), 'rank-branch-clerk');
    const seller = await createStaff(prisma, 'STAFF', nextPhone(), 'rank-marketer');
    await prisma.user.update({ where: { id: staff.id }, data: { branchId: branch.id } });
    clerk = (await loginStaff(app, staff.phone)).auth;
    marketer = (await loginStaff(app, seller.phone)).auth;
  });

  afterAll(async () => {
    await app.close();
  });

  it('gives the number alone for someone new, and refuses a barcode that is not a document', async () => {
    const res = await read(clerk, IQAMA).expect(200);
    expect(res.body).toMatchObject({ idNumber: IQAMA, name: null, phone: null, known: false, reviewName: false });
    await read(clerk, '6281234567890').expect(400);
    await read(clerk, 'شةؤ123456').expect(400);
  });

  it('fills a returning customer from their record for the counter, and never for a marketer', async () => {
    const phone = nextPhone();
    await prisma.user.create({ data: { phone, role: 'PASSENGER', name: 'محمد أسلم خان', idType: 'IQAMA', idNumber: IQAMA, gender: 'MALE', nationality: 'باكستاني' } });
    const res = await read(clerk, IQAMA).expect(200);
    expect(res.body).toMatchObject({ idNumber: IQAMA, name: 'محمد أسلم خان', phone, gender: 'MALE', nationality: 'باكستاني', known: true });
    const other = await read(marketer, IQAMA).expect(200);
    expect(other.body).toMatchObject({ idNumber: IQAMA, name: null, phone: null, known: false });
  });

  it('reads a passport from a photo, and says when the photo has none', async () => {
    const res = await request(app.getHttpServer()).post(`${API}/branch-bookings/document/photo`).set(clerk).attach('photo', PASSPORT_PHOTO).expect(200);
    expect(res.body).toMatchObject({ idNumber: 'AB1234567', name: 'MOHAMMED ASLAM KHAN', gender: 'MALE', nationality: 'باكستاني', birthDate: '1985-03-14', expiresOn: '2029-05-20', reviewName: true });
    await request(app.getHttpServer()).post(`${API}/branch-bookings/document/photo`).set(clerk).expect(400);
    await request(app.getHttpServer()).post(`${API}/branch-bookings/document/photo`).set(clerk).attach('photo', readFileSync(__filename), 'a.jpg').expect(400);
  });

  it('keeps the number out of the audit log, and is closed without a sign-in', async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const logs = await prisma.auditLog.findMany({ where: { action: { contains: 'branch-bookings/document' } } });
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(IQAMA);
    await request(app.getHttpServer()).post(`${API}/branch-bookings/document`).send({ code: IQAMA }).expect(401);
  });
});
