import { Prisma, TripLiveStatus, TripStage, TripStatus } from '@prisma/client';
import { requestActor } from '../request-context';

/**
 * The one status of a trip: مسودة ← مفتوحة ← في الطريق ← منفذة, or ملغاة. It is stored on the trip (Trip.stage) by a database
 * trigger, so every screen of every program reads the same word. What a screen adds beside it (the point the bus is at,
 * closed sales, a late start) is a detail or an alert, never another status.
 */
export const TRIP_STAGES: TripStage[] = ['DRAFT', 'OPEN', 'ON_ROAD', 'EXECUTED', 'CANCELLED'];

export const TRIP_STAGE_LABELS: Record<TripStage, string> = {
  DRAFT: 'مسودة',
  OPEN: 'مفتوحة',
  ON_ROAD: 'في الطريق',
  EXECUTED: 'منفذة',
  CANCELLED: 'ملغاة',
};

export const TRIP_STAGE_TONES: Record<TripStage, 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  DRAFT: 'neutral',
  OPEN: 'warning',
  ON_ROAD: 'info',
  EXECUTED: 'success',
  CANCELLED: 'danger',
};

export const SYSTEM_ACTOR = 'النظام';
export const START_DUE_ALERT = 'تنبيه: حان موعدها';

const PROGRAM_LABELS: Record<string, string> = { panel: 'لوحة التحكم', cashier: 'برنامج الكاشير', team: 'تطبيق الفريق' };

/** The rule the trigger applies ("trip_stage_of" in migration 20270223090000_trip_stage); change both together. */
export function tripStageOf(trip: { tripStatus: TripStatus; liveStatus: TripLiveStatus }): TripStage {
  if (trip.tripStatus === 'CANCELLED') return 'CANCELLED';
  if (trip.tripStatus === 'DRAFT') return 'DRAFT';
  if (trip.tripStatus === 'COMPLETED' || trip.liveStatus === 'ARRIVED') return 'EXECUTED';
  if (trip.liveStatus !== 'NOT_STARTED') return 'ON_ROAD';
  return 'OPEN';
}

/**
 * The whole DR journey's status from its legs'. It is executed only once every leg that still runs is; a cancelled leg does
 * not hold it back, and a journey whose legs are all cancelled is cancelled.
 */
export function journeyStage(legs: TripStage[]): TripStage {
  const running = legs.filter((stage) => stage !== 'CANCELLED');
  if (running.length === 0) return 'CANCELLED';
  if (running.every((stage) => stage === 'EXECUTED')) return 'EXECUTED';
  if (running.every((stage) => stage === 'DRAFT')) return 'DRAFT';
  // Once the way there is done or moving, the journey is under way until its return is executed too.
  if (running.some((stage) => stage === 'ON_ROAD' || stage === 'EXECUTED')) return 'ON_ROAD';
  return 'OPEN';
}

/** «حان موعدها» is only an alert on an open trip whose time has passed: never on one on the road, executed or cancelled. */
export function startDueAlert(trip: { stage: TripStage; departureTime: Date }, now = new Date()): string | null {
  return trip.stage === 'OPEN' && trip.departureTime <= now ? START_DUE_ALERT : null;
}

export const TRIP_STAGE_SELECT = { stage: true, stageAt: true, stageByName: true, departureTime: true } satisfies Prisma.TripSelect;

/** What every screen shows of a trip's status: the word, its colour, the late alert, and who changed it last and when. */
export function tripStageView(trip: { stage: TripStage; stageAt: Date | null; stageByName: string | null; departureTime: Date }, now = new Date()) {
  return {
    stage: trip.stage,
    stageLabel: TRIP_STAGE_LABELS[trip.stage],
    stageTone: TRIP_STAGE_TONES[trip.stage],
    stageAlert: startDueAlert(trip, now),
    stageAt: trip.stageAt,
    stageByName: trip.stageByName,
  };
}

type Db = Pick<Prisma.TransactionClient, 'trip' | 'tripStageLog' | 'user' | '$executeRaw'>;

/**
 * Writes «سجل الحالة» for trips whose stage has just changed, in the transaction that changed it. Call it after any write
 * that may move a trip's status: a trip whose stage is the one last logged is skipped, so a needless call changes nothing.
 * Who and which screen are read from the request being answered; outside one, the system did it.
 */
export async function recordTripStage(db: Db, tripIds: string[], options: { note?: string } = {}) {
  if (tripIds.length === 0) return;
  const [trips, last] = await Promise.all([
    db.trip.findMany({ where: { id: { in: tripIds } }, select: { id: true, stage: true } }),
    db.tripStageLog.findMany({ where: { tripId: { in: tripIds } }, orderBy: [{ tripId: 'asc' }, { createdAt: 'desc' }], distinct: ['tripId'], select: { tripId: true, toStage: true } }),
  ]);
  const before = new Map(last.map((log) => [log.tripId, log.toStage]));
  // A draft just made has no history worth a line; its publishing is the first one.
  const changed = trips.filter((trip) => (before.get(trip.id) ?? 'DRAFT') !== trip.stage);
  if (changed.length === 0) return;

  const actor = requestActor();
  const name = actor ? (await db.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? null : SYSTEM_ACTOR;
  await db.tripStageLog.createMany({
    data: changed.map((trip) => ({
      tripId: trip.id,
      fromStage: before.get(trip.id) ?? null,
      toStage: trip.stage,
      actorId: actor?.userId ?? null,
      actorName: name,
      program: actor?.program ?? null,
      screen: actor?.screen ?? null,
      note: options.note ?? null,
    })),
  });
  // Raw, so that naming who changed it is not itself an edit of the trip (updatedAt stays).
  await db.$executeRaw`UPDATE "Trip" SET "stageById" = ${actor?.userId ?? null}, "stageByName" = ${name} WHERE "id" IN (${Prisma.join(changed.map((trip) => trip.id))})`;
}

export const STAGE_LOG_SELECT = {
  id: true,
  fromStage: true,
  toStage: true,
  actorId: true,
  actorName: true,
  program: true,
  screen: true,
  note: true,
  createdAt: true,
} satisfies Prisma.TripStageLogSelect;

/** One line of «سجل الحالة» in words: who, when, from what to what, and where from. */
export function stageLogView(log: Prisma.TripStageLogGetPayload<{ select: typeof STAGE_LOG_SELECT }>) {
  const place = [log.program ? PROGRAM_LABELS[log.program] ?? null : null, log.screen].filter(Boolean).join(' · ');
  return {
    id: log.id,
    fromStage: log.fromStage,
    toStage: log.toStage,
    fromLabel: log.fromStage ? TRIP_STAGE_LABELS[log.fromStage] : null,
    toLabel: TRIP_STAGE_LABELS[log.toStage],
    actorName: log.actorName,
    isSystem: log.actorName === SYSTEM_ACTOR && !log.actorId,
    place: place || null,
    note: log.note,
    createdAt: log.createdAt,
  };
}
