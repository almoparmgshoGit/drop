import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';

export interface CrewActor {
  userId: string;
  role: string;
  name?: string | null;
  permissions: string[];
}

export interface UploadedInspectionFile {
  buffer: Buffer;
  size: number;
  originalname?: string;
}

/** What the driver photographs before the trip (team app 02a), in the order the screen shows them. */
export const INSPECTION_ITEMS = ['TIRES', 'AC', 'FUEL', 'CLEANLINESS'] as const;
export type InspectionItem = (typeof INSPECTION_ITEMS)[number];

export const MAX_INSPECTION_PHOTO_BYTES = 10 * 1024 * 1024;

/** A position this recent means the bus's location is being shared right now. */
const TRACKING_FRESH_MS = 5 * 60 * 1000;

/** The file's own bytes say what it is; the name and the declared type can be anything. */
const imageTypeOf = (file: Buffer): string | null => {
  if (file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff) return 'image/jpeg';
  if (file.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (file.subarray(0, 4).toString('latin1') === 'RIFF' && file.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
};

const isInspectionItem = (item: string): item is InspectionItem => (INSPECTION_ITEMS as readonly string[]).includes(item);

/**
 * Crew readiness before a trip, from the team app. The supervisor confirms receiving the manifest and the custody,
 * the driver photographs the bus, and the supervisor tells the office the crew is ready. All of it informs the office;
 * none of it holds the trip back.
 */
@Injectable()
export class CrewReadinessService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
  ) {}

  private async tripFor(actor: CrewActor, tripId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        id: true,
        tripStatus: true,
        manifestSentAt: true,
        drivers: { select: { userId: true, user: { select: { name: true } } } },
        supervisors: { select: { userId: true, manifestReceivedAt: true, custodyReceivedAt: true, readyConfirmedAt: true } },
      },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const isAdmin = actor.role === 'ADMIN';
    const supervisor = trip.supervisors.find((row) => row.userId === actor.userId) ?? null;
    const driver = trip.drivers.some((row) => row.userId === actor.userId);
    if (!isAdmin && !supervisor && !driver) throw new ForbiddenException('هذه الرحلة غير مسندة إليك');
    return { trip, supervisor, driver };
  }

  private assertNotOver(trip: { tripStatus: string }) {
    if (trip.tripStatus === 'COMPLETED' || trip.tripStatus === 'CANCELLED') throw new ConflictException('انتهت هذه الرحلة');
  }

  /** The trip's custody that the supervisor holds: issued to them for this trip, whatever its state now. */
  private custodyOf(tripId: string, userId: string) {
    return this.prisma.custody.findFirst({
      where: { tripId, recipientId: userId },
      orderBy: { issuedAt: 'desc' },
      select: { id: true, amount: true, status: true },
    });
  }

  async readiness(actor: CrewActor, tripId: string) {
    const { trip, supervisor } = await this.tripFor(actor, tripId);
    const driverIds = trip.drivers.map((row) => row.userId);
    const [custody, photos, location] = await Promise.all([
      supervisor ? this.custodyOf(tripId, actor.userId) : null,
      this.prisma.tripInspectionPhoto.findMany({
        where: { tripId, driverId: { in: driverIds } },
        select: { driverId: true, item: true, updatedAt: true },
      }),
      this.prisma.tripLocation.findUnique({ where: { tripId }, select: { reportedById: true, source: true, recordedAt: true } }),
    ]);

    // Any one of the trip's drivers may have done the check; the newest photo of each item counts.
    const items = INSPECTION_ITEMS.map((item) => {
      const latest = photos.filter((photo) => photo.item === item).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
      return { item, photographedAt: latest?.updatedAt ?? null };
    });
    const trackingFresh = !!location && Date.now() - location.recordedAt.getTime() <= TRACKING_FRESH_MS;
    const trackingByDriver = trackingFresh && (location.source === 'DEVICE' || (!!location.reportedById && driverIds.includes(location.reportedById)));

    return {
      isSupervisor: !!supervisor,
      manifest: { available: !!trip.manifestSentAt, receivedAt: supervisor?.manifestReceivedAt ?? null },
      custody: { available: !!custody, amount: custody ? Number(custody.amount) : null, receivedAt: supervisor?.custodyReceivedAt ?? null },
      inspection: { done: items.every((row) => row.photographedAt), items },
      tracking: { on: trackingByDriver, lastAt: location?.recordedAt ?? null },
      readyConfirmedAt: supervisor?.readyConfirmedAt ?? null,
    };
  }

  private async supervisorRow(actor: CrewActor, tripId: string) {
    const { trip, supervisor } = await this.tripFor(actor, tripId);
    if (!supervisor) throw new ForbiddenException('تأكيد الجاهزية لمشرف الرحلة فقط');
    this.assertNotOver(trip);
    return { trip, supervisor };
  }

  async confirmManifest(actor: CrewActor, tripId: string) {
    const { trip, supervisor } = await this.supervisorRow(actor, tripId);
    if (!trip.manifestSentAt) throw new ConflictException('لم يُرسل المكتب كشف الركاب بعد');
    if (!supervisor.manifestReceivedAt) {
      await this.prisma.tripSupervisor.update({ where: { tripId_userId: { tripId, userId: actor.userId } }, data: { manifestReceivedAt: new Date() } });
    }
    return this.readiness(actor, tripId);
  }

  async confirmCustody(actor: CrewActor, tripId: string) {
    const { supervisor } = await this.supervisorRow(actor, tripId);
    if (!(await this.custodyOf(tripId, actor.userId))) throw new ConflictException('لم تُصرف لك عهدة على هذه الرحلة');
    if (!supervisor.custodyReceivedAt) {
      await this.prisma.tripSupervisor.update({ where: { tripId_userId: { tripId, userId: actor.userId } }, data: { custodyReceivedAt: new Date() } });
    }
    return this.readiness(actor, tripId);
  }

  /** Tells the office once; confirming again changes nothing and sends nothing. */
  async confirmReady(actor: CrewActor, tripId: string) {
    const { supervisor } = await this.supervisorRow(actor, tripId);
    if (!supervisor.readyConfirmedAt) {
      const updated = await this.prisma.tripSupervisor.updateMany({
        where: { tripId, userId: actor.userId, readyConfirmedAt: null },
        data: { readyConfirmedAt: new Date() },
      });
      // Two taps at once: only the one that set it tells the office.
      if (updated.count === 1) {
        await this.notifications
          .toStaff(this.prisma, 'STAFF_CREW_READY', ['trips.start', 'trips.manage'], { senderName: actor.name ?? '' }, { tripId, exceptUserId: actor.userId })
          .catch(() => {});
      }
    }
    return this.readiness(actor, tripId);
  }

  // ---- The driver's check before the trip ----

  async inspection(actor: CrewActor, tripId: string) {
    const { trip, driver } = await this.tripFor(actor, tripId);
    const driverIds = trip.drivers.map((row) => row.userId);
    // A driver sees their own photos; the supervisor sees every driver's.
    const photos = await this.prisma.tripInspectionPhoto.findMany({
      where: { tripId, driverId: driver && actor.role !== 'ADMIN' ? actor.userId : { in: driverIds } },
      select: { id: true, driverId: true, item: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
    });
    return {
      items: INSPECTION_ITEMS.map((item) => {
        const photo = photos.find((row) => row.item === item);
        return { item, photoId: photo?.id ?? null, photographedAt: photo?.updatedAt ?? null };
      }),
    };
  }

  async savePhoto(actor: CrewActor, tripId: string, item: string, file: UploadedInspectionFile | undefined) {
    if (!isInspectionItem(item)) throw new BadRequestException('بند الفحص غير معروف');
    const { trip, driver } = await this.tripFor(actor, tripId);
    if (!driver) throw new ForbiddenException('فحص الباص لسائق الرحلة فقط');
    this.assertNotOver(trip);
    if (!file?.buffer?.length) throw new BadRequestException('أرفق صورة البند');
    if (file.size > MAX_INSPECTION_PHOTO_BYTES) throw new BadRequestException('الصورة أكبر من 10 ميجابايت');
    const mimeType = imageTypeOf(file.buffer);
    if (!mimeType) throw new BadRequestException('الملف ليس صورة');

    const data = { fileName: `${item.toLowerCase()}.${mimeType.split('/')[1]}`, mimeType, size: file.size, data: file.buffer };
    await this.prisma.tripInspectionPhoto.upsert({
      where: { tripId_driverId_item: { tripId, driverId: actor.userId, item } },
      create: { tripId, driverId: actor.userId, item, ...data },
      update: data,
    });
    return this.inspection(actor, tripId);
  }

  async photo(actor: CrewActor, tripId: string, photoId: string) {
    const { trip, driver } = await this.tripFor(actor, tripId);
    const photo = await this.prisma.tripInspectionPhoto.findFirst({ where: { id: photoId, tripId } });
    if (!photo) throw new NotFoundException('الصورة غير موجودة');
    // A second driver on the trip sees only their own; the supervisor sees all of the trip's.
    const supervisesTrip = trip.supervisors.some((row) => row.userId === actor.userId);
    if (actor.role !== 'ADMIN' && driver && !supervisesTrip && photo.driverId !== actor.userId) throw new ForbiddenException('هذه الصورة ليست لك');
    return photo;
  }
}
