/**
 * «تصحيح الرحلات القديمة»: trips that ended long ago whose crew never recorded leaving, or never recorded arriving, still
 * read مفتوحة or في الطريق. This marks them منفذة, once, so every screen agrees and their unpaid bookings reach «غير محصّل بعد
 * الرحلة». Recent ones need nothing: the server's sweep executes them by itself.
 *
 * Reads only, unless --apply is given:
 *   npx ts-node prisma/fix-old-trip-stages.ts                      lists every trip it would change, and what each still owes
 *   npx ts-node prisma/fix-old-trip-stages.ts --apply              changes them all
 *   npx ts-node prisma/fix-old-trip-stages.ts --only=CODE,CODE     only these trips (with or without --apply)
 *   npx ts-node prisma/fix-old-trip-stages.ts --skip=CODE          all but these, for a trip that never ran: cancel it instead
 *
 * Run it after migration 20270223090000_trip_stage. A stopped trip is listed and left alone: why it stopped decides.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');
const codesOf = (flag: string) => {
  const found = process.argv.find((arg) => arg.startsWith(`--${flag}=`));
  return found ? found.slice(flag.length + 3).split(',').map((code) => code.trim()).filter(Boolean) : [];
};
const only = codesOf('only');
const skip = codesOf('skip');
const DAY_MS = 24 * 60 * 60 * 1000;
const NOTE = 'تصحيح حالة رحلة قديمة انتهى موعدها';

async function main() {
  // A day past its end at the least: a trip that may still be running is never touched.
  const before = new Date(Date.now() - DAY_MS);
  const trips = await prisma.trip.findMany({
    where: {
      stage: { in: ['OPEN', 'ON_ROAD'] },
      arrivalTime: { lt: before },
      ...(only.length || skip.length ? { tripCode: { ...(only.length && { in: only }), ...(skip.length && { notIn: skip }) } } : {}),
    },
    orderBy: { departureTime: 'asc' },
    select: {
      id: true,
      tripCode: true,
      stage: true,
      liveStatus: true,
      departureTime: true,
      executedAt: true,
      _count: { select: { bookings: { where: { status: { in: ['CONFIRMED', 'BOARDED'] }, payment: { status: { notIn: ['COMPLETED', 'SIMULATED'] } } } } } },
    },
  });
  const due = trips.filter((trip) => trip.liveStatus !== 'STOPPED');
  const stopped = trips.filter((trip) => trip.liveStatus === 'STOPPED');
  for (const trip of due) {
    console.log(`${trip.tripCode}  ${trip.departureTime.toISOString().slice(0, 16)}  ${trip.stage} -> EXECUTED  boarding closed: ${trip.executedAt ? 'yes' : 'no'}  unpaid bookings: ${trip._count.bookings}`);
  }
  for (const trip of stopped) console.log(`${trip.tripCode}  stopped, left as it is`);
  console.log(`${due.length} trip(s) to correct${apply ? '' : ' (dry run, nothing written; add --apply)'}`);
  if (!apply || due.length === 0) return;

  let done = 0;
  for (const trip of due) {
    await prisma.$transaction(async (tx) => {
      // Checked again on the write, in case an employee corrected it meanwhile.
      const { count } = await tx.trip.updateMany({ where: { id: trip.id, tripStatus: 'PUBLISHED', liveStatus: trip.liveStatus }, data: { tripStatus: 'COMPLETED' } });
      if (count === 0) return;
      await tx.tripStageLog.create({ data: { tripId: trip.id, fromStage: trip.stage, toStage: 'EXECUTED', actorName: 'النظام', note: NOTE } });
      await tx.$executeRaw`UPDATE "Trip" SET "stageByName" = 'النظام' WHERE "id" = ${trip.id}`;
      done += 1;
    });
  }
  console.log(`${done} trip(s) corrected`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
