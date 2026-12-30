import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { CREW_WINDOW_SELECT, crewWindow } from '../../common/utils/crew-window.util';
import { cleanFileName } from '../cash/cash.service';
import { fileTypeOf } from '../trip-reports/trip-reports.service';
import { CreateRoadStopDto, SaveRoadLogDto, UpdateRoadStopDto } from './trip-road-log.dto';

export interface RoadLogActor {
  userId: string;
  role: string;
  permissions: string[];
}

export interface UploadedRoadPhoto {
  originalname: string;
  buffer: Buffer;
  size: number;
}

export const MAX_ROAD_PHOTO_BYTES = 10 * 1024 * 1024;

// The photo's bytes stay out of every read but its own download.
const LOG_FIELDS = {
  startOdometer: true,
  endOdometer: true,
  fuelLevel: true,
  actualStartAt: true,
  actualEndAt: true,
  note: true,
  endPhotoName: true,
  endPhotoSize: true,
  endPhotoAt: true,
  updatedByName: true,
  updatedAt: true,
} satisfies Prisma.TripRoadLogSelect;

const STOP_FIELDS = {
  id: true,
  type: true,
  at: true,
  lat: true,
  lng: true,
  accuracy: true,
  fuelLiters: true,
  amount: true,
  note: true,
  createdByName: true,
  updatedByName: true,
} satisfies Prisma.TripRoadStopSelect;

type Mode = 'crew' | 'office';

@Injectable()
export class TripRoadLogService {
  constructor(private prisma: PrismaService) {}

  private async assertAssigned(actor: RoadLogActor, tripId: string) {
    if (actor.role === 'ADMIN') return;
    const assigned = await this.prisma.trip.count({
      where: { id: tripId, OR: [{ drivers: { some: { userId: actor.userId } } }, { supervisors: { some: { userId: actor.userId } } }] },
    });
    if (assigned === 0) throw new ForbiddenException('هذه الرحلة غير مسندة إليك');
  }

  private async tripOf(tripId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: { id: true, tripCode: true, tripStatus: true, liveStatus: true, financeClosedAt: true, reverseOf: { select: { financeClosedAt: true } }, ...CREW_WINDOW_SELECT },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    return trip;
  }

  private static isClosed(trip: { financeClosedAt: Date | null; reverseOf: { financeClosedAt: Date | null } | null }) {
    // A way back's account is closed on its way there.
    return !!trip.financeClosedAt || !!trip.reverseOf?.financeClosedAt;
  }

  /**
   * The crew writes the log from when the trip opens to them until its account is closed: during the trip, and after it to
   * fix a reading. The office is not held to either.
   */
  private async assertCanWrite(actor: RoadLogActor, tripId: string, mode: Mode) {
    const trip = await this.tripOf(tripId);
    if (mode === 'office') return trip;
    await this.assertAssigned(actor, tripId);
    if (trip.tripStatus !== 'PUBLISHED' && trip.tripStatus !== 'COMPLETED') throw new ConflictException('هذه الرحلة غير قائمة');
    if (TripRoadLogService.isClosed(trip)) throw new ConflictException('أُغلق حساب هذه الرحلة، فلا يُعدَّل سجل الطريق إلا من المكتب');
    if (actor.role !== 'ADMIN' && !crewWindow(trip).isTripOpen) throw new ConflictException('لم تُفتح هذه الرحلة لك بعد');
    return trip;
  }

  private async nameOf(actor: RoadLogActor) {
    const user = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    return user?.name ?? null;
  }

  /** The log with its stops; the actual times fall back to when the trip was started and when it arrived. */
  private async view(tripId: string) {
    const trip = await this.tripOf(tripId);
    const [log, stops, started, arrived] = await Promise.all([
      this.prisma.tripRoadLog.findUnique({ where: { tripId }, select: LOG_FIELDS }),
      this.prisma.tripRoadStop.findMany({ where: { tripId }, select: STOP_FIELDS, orderBy: { at: 'asc' } }),
      // A trip the office only marked executed has no recorded start, and the moment it was marked is not its arrival.
      this.prisma.tripStatusUpdate.findFirst({ where: { tripId, status: { in: ['AT_POINT', 'ON_ROAD'] } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
      this.prisma.tripStatusUpdate.findFirst({ where: { tripId, status: 'ARRIVED' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);
    const startOdometer = log?.startOdometer ?? null;
    const endOdometer = log?.endOdometer ?? null;
    return {
      tripId,
      tripCode: trip.tripCode,
      tripStatus: trip.tripStatus,
      liveStatus: trip.liveStatus,
      isAccountClosed: TripRoadLogService.isClosed(trip),
      log: {
        startOdometer,
        endOdometer,
        distanceKm: startOdometer !== null && endOdometer !== null ? endOdometer - startOdometer : null,
        fuelLevel: log?.fuelLevel ?? null,
        actualStartAt: log?.actualStartAt ?? started?.createdAt ?? null,
        actualEndAt: log?.actualEndAt ?? (started && trip.liveStatus === 'ARRIVED' ? (arrived?.createdAt ?? null) : null),
        // Whether the times were typed, or read from the trip's status updates.
        isStartTyped: !!log?.actualStartAt,
        isEndTyped: !!log?.actualEndAt,
        note: log?.note ?? null,
        hasPhoto: !!log?.endPhotoName,
        photoName: log?.endPhotoName ?? null,
        photoAt: log?.endPhotoAt ?? null,
        updatedByName: log?.updatedByName ?? null,
        updatedAt: log?.updatedAt ?? null,
      },
      stops: stops.map((stop) => ({ ...stop, fuelLiters: stop.fuelLiters === null ? null : Number(stop.fuelLiters), amount: stop.amount === null ? null : Number(stop.amount) })),
    };
  }

  async readForCrew(actor: RoadLogActor, tripId: string) {
    await this.assertAssigned(actor, tripId);
    const result = await this.view(tripId);
    const trip = await this.tripOf(tripId);
    const canEdit =
      actor.permissions.includes('crew.status') &&
      (trip.tripStatus === 'PUBLISHED' || trip.tripStatus === 'COMPLETED') &&
      !result.isAccountClosed &&
      (actor.role === 'ADMIN' || crewWindow(trip).isTripOpen);
    return { ...result, canEdit };
  }

  readForOffice(tripId: string) {
    return this.view(tripId);
  }

  async saveLog(actor: RoadLogActor, tripId: string, dto: SaveRoadLogDto, mode: Mode) {
    await this.assertCanWrite(actor, tripId, mode);
    const current = await this.prisma.tripRoadLog.findUnique({ where: { tripId }, select: { startOdometer: true, endOdometer: true, actualStartAt: true, actualEndAt: true } });
    const pick = <T>(sent: T | undefined, stored: T | null | undefined) => (sent === undefined ? (stored ?? null) : sent);
    const start = pick(dto.startOdometer, current?.startOdometer);
    const end = pick(dto.endOdometer, current?.endOdometer);
    if (start !== null && end !== null && end < start) throw new BadRequestException('قراءة العداد عند الوصول أقل من قراءته عند الانطلاق');
    const asDate = (value: string | null | undefined) => (value === undefined ? undefined : value ? new Date(value) : null);
    const startAt = pick(asDate(dto.actualStartAt), current?.actualStartAt);
    const endAt = pick(asDate(dto.actualEndAt), current?.actualEndAt);
    if (startAt && endAt && endAt < startAt) throw new BadRequestException('وقت الوصول قبل وقت الانطلاق');

    const data = {
      ...(dto.startOdometer !== undefined && { startOdometer: dto.startOdometer }),
      ...(dto.endOdometer !== undefined && { endOdometer: dto.endOdometer }),
      ...(dto.fuelLevel !== undefined && { fuelLevel: dto.fuelLevel }),
      ...(dto.actualStartAt !== undefined && { actualStartAt: dto.actualStartAt ? new Date(dto.actualStartAt) : null }),
      ...(dto.actualEndAt !== undefined && { actualEndAt: dto.actualEndAt ? new Date(dto.actualEndAt) : null }),
      ...(dto.note !== undefined && { note: dto.note || null }),
      updatedById: actor.userId,
      updatedByName: await this.nameOf(actor),
    };
    await this.prisma.tripRoadLog.upsert({ where: { tripId }, create: { tripId, ...data }, update: data });
    return mode === 'crew' ? this.readForCrew(actor, tripId) : this.view(tripId);
  }

  async savePhoto(actor: RoadLogActor, tripId: string, file: UploadedRoadPhoto | undefined, mode: Mode) {
    if (!file) throw new BadRequestException('لم تصل الصورة');
    await this.assertCanWrite(actor, tripId, mode);
    const type = fileTypeOf(file.buffer);
    if (!type || type.isVideo) throw new BadRequestException('الملف ليس صورة');
    if (file.size > MAX_ROAD_PHOTO_BYTES) throw new BadRequestException('الصورة أكبر من 10 ميجابايت');
    const data = {
      endPhotoName: cleanFileName(file.originalname),
      endPhotoMime: type.mimeType,
      endPhotoSize: file.size,
      endPhotoData: file.buffer,
      endPhotoAt: new Date(),
      updatedById: actor.userId,
      updatedByName: await this.nameOf(actor),
    };
    await this.prisma.tripRoadLog.upsert({ where: { tripId }, create: { tripId, ...data }, update: data });
    return mode === 'crew' ? this.readForCrew(actor, tripId) : this.view(tripId);
  }

  async photo(actor: RoadLogActor, tripId: string, mode: Mode) {
    if (mode === 'crew') await this.assertAssigned(actor, tripId);
    const log = await this.prisma.tripRoadLog.findUnique({ where: { tripId }, select: { endPhotoName: true, endPhotoMime: true, endPhotoSize: true, endPhotoData: true } });
    if (!log?.endPhotoData || !log.endPhotoName || !log.endPhotoMime) throw new NotFoundException('لا توجد صورة للعداد');
    return { fileName: log.endPhotoName, mimeType: log.endPhotoMime, size: log.endPhotoSize ?? log.endPhotoData.length, data: log.endPhotoData };
  }

  async addStop(actor: RoadLogActor, tripId: string, dto: CreateRoadStopDto, mode: Mode) {
    if ((dto.lat === undefined) !== (dto.lng === undefined)) throw new BadRequestException('الموقع غير مكتمل');
    const idempotencyKey = dto.idempotencyKey ? `${actor.userId}:${dto.idempotencyKey}` : null;
    if (idempotencyKey) {
      const repeated = await this.prisma.tripRoadStop.findUnique({ where: { idempotencyKey }, select: { tripId: true } });
      if (repeated && repeated.tripId === tripId) return mode === 'crew' ? this.readForCrew(actor, tripId) : this.view(tripId);
    }
    const trip = await this.assertCanWrite(actor, tripId, mode);
    // A stop tapped on the road needs the trip under way; one added afterwards carries its own time.
    if (mode === 'crew' && !dto.at && (trip.tripStatus !== 'PUBLISHED' || trip.liveStatus === 'NOT_STARTED')) throw new ConflictException('ابدأ الرحلة أولًا');
    const at = dto.at ? new Date(dto.at) : new Date();
    if (at.getTime() > Date.now() + 5 * 60_000) throw new BadRequestException('وقت التوقف في المستقبل');
    try {
      await this.prisma.tripRoadStop.create({
        data: {
          tripId,
          type: dto.type,
          at,
          lat: dto.lat,
          lng: dto.lng,
          accuracy: dto.accuracy,
          fuelLiters: dto.fuelLiters,
          amount: dto.amount,
          note: dto.note || null,
          idempotencyKey,
          createdById: actor.userId,
          createdByName: await this.nameOf(actor),
        },
      });
    } catch (err) {
      // The same tap arrived twice at once: the first one recorded it.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
    return mode === 'crew' ? this.readForCrew(actor, tripId) : this.view(tripId);
  }

  private async stopOf(tripId: string, stopId: string) {
    const stop = await this.prisma.tripRoadStop.findFirst({ where: { id: stopId, tripId }, select: { id: true } });
    if (!stop) throw new NotFoundException('التوقف غير موجود');
  }

  async updateStop(actor: RoadLogActor, tripId: string, stopId: string, dto: UpdateRoadStopDto, mode: Mode) {
    await this.assertCanWrite(actor, tripId, mode);
    await this.stopOf(tripId, stopId);
    if (dto.at && new Date(dto.at).getTime() > Date.now() + 5 * 60_000) throw new BadRequestException('وقت التوقف في المستقبل');
    await this.prisma.tripRoadStop.update({
      where: { id: stopId },
      data: {
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.at !== undefined && { at: new Date(dto.at) }),
        ...(dto.fuelLiters !== undefined && { fuelLiters: dto.fuelLiters }),
        ...(dto.amount !== undefined && { amount: dto.amount }),
        ...(dto.note !== undefined && { note: dto.note || null }),
        updatedByName: await this.nameOf(actor),
      },
    });
    return mode === 'crew' ? this.readForCrew(actor, tripId) : this.view(tripId);
  }

  async deleteStop(actor: RoadLogActor, tripId: string, stopId: string, mode: Mode) {
    await this.assertCanWrite(actor, tripId, mode);
    await this.stopOf(tripId, stopId);
    await this.prisma.tripRoadStop.delete({ where: { id: stopId } });
    return mode === 'crew' ? this.readForCrew(actor, tripId) : this.view(tripId);
  }
}
