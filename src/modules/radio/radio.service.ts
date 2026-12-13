import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { Prisma, RadioChannel, RadioChannelMember } from '@prisma/client';
import { EXTRA_RANKS_SELECT, ALL_PERMISSIONS, PERMISSION_GROUPS, permissionsOf } from '../../common/permissions';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { crewWindow, CREW_WINDOW_SELECT } from '../../common/utils/crew-window.util';
import { channelRoom, parseRoom, radioConfig, RECORDER_IDENTITY, tripRoom } from './radio.config';
import { RadioRecorderService } from './radio-recorder.service';

export interface RadioActor {
  userId: string;
  role: string;
  name?: string | null;
  branchId?: string | null;
  permissions: string[];
}

interface Access {
  canListen: boolean;
  canTalk: boolean;
}

const NO_ACCESS: Access = { canListen: false, canTalk: false };
const HOUR_MS = 60 * 60 * 1000;
/** A trip's channel stays on the air this long after its arrival, for the way back to the garage. */
const TRIP_AFTER_ARRIVAL_MS = 6 * HOUR_MS;
const TOKEN_TTL = '2h';
const LOG_PAGE = 30;

export interface ChannelInput {
  name?: string;
  description?: string | null;
  adminOnly?: boolean;
  permissions?: string[];
  branchId?: string | null;
  listenOnly?: boolean;
  isActive?: boolean;
  sortOrder?: number;
}

const tripLabel = (trip: { tripCode: string; origin: string; destination: string }) => ({
  name: trip.tripCode.split('-')[0],
  subtitle: `${trip.origin} ← ${trip.destination}`,
});

/**
 * The team app's walkie-talkie. Channels are rows managed from the panel; each running trip also has a channel of its
 * own for its crew. Who may hear and talk is decided here, every time, and carried into the LiveKit token, so the
 * voice server never lets anyone further than this service allowed.
 */
@Injectable()
export class RadioService {
  private readonly logger = new Logger(RadioService.name);

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private recorder: RadioRecorderService,
  ) {}

  private manages(actor: { permissions: string[] }) {
    return actor.permissions.includes('radio.manage');
  }

  /** Hearing and talking on one channel, from its settings, the employee's permissions and branch, and their membership. */
  accessOf(channel: RadioChannel, actor: { permissions: string[]; branchId?: string | null }, member?: Pick<RadioChannelMember, 'status' | 'canTalk'> | null): Access {
    if (!channel.isActive) return NO_ACCESS;
    const manage = this.manages(actor);
    if (manage) return { canListen: true, canTalk: true };
    if (member?.status === 'ACTIVE') return { canListen: true, canTalk: member.canTalk };
    const usesRadio = actor.permissions.includes('radio.use');
    if (channel.kind === 'EMERGENCY') return usesRadio ? { canListen: true, canTalk: true } : NO_ACCESS;
    if (channel.adminOnly) return NO_ACCESS;
    if (channel.branchId && channel.branchId !== actor.branchId) return NO_ACCESS;
    const audience = channel.permissions.length ? channel.permissions.some((permission) => actor.permissions.includes(permission)) : usesRadio;
    if (!audience) return NO_ACCESS;
    return { canListen: true, canTalk: !channel.listenOnly };
  }

  /** The trips whose channel is on the air now: published, open to their crew, and not long arrived. */
  private runningTripsWhere(now: Date): Prisma.TripWhereInput {
    return { tripStatus: { in: ['PUBLISHED', 'COMPLETED'] }, arrivalTime: { gt: new Date(now.getTime() - TRIP_AFTER_ARRIVAL_MS) } };
  }

  private async runningTrips(actor: RadioActor) {
    const now = new Date();
    const assigned = { OR: [{ drivers: { some: { userId: actor.userId } } }, { supervisors: { some: { userId: actor.userId } } }] };
    const trips = await this.prisma.trip.findMany({
      where: { ...this.runningTripsWhere(now), ...(this.manages(actor) ? {} : assigned) },
      orderBy: { departureTime: 'asc' },
      take: 40,
      select: { id: true, tripCode: true, origin: true, destination: true, arrivalTime: true, ...CREW_WINDOW_SELECT },
    });
    return trips.filter((trip) => crewWindow(trip, now.getTime()).isTripOpen);
  }

  private async tripAccess(actor: RadioActor, tripId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        id: true,
        tripCode: true,
        origin: true,
        destination: true,
        arrivalTime: true,
        drivers: { where: { userId: actor.userId }, select: { id: true } },
        supervisors: { where: { userId: actor.userId }, select: { id: true } },
      },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const crew = trip.drivers.length > 0 || trip.supervisors.length > 0;
    if (!crew && !this.manages(actor) && !this.runsTrips(actor)) throw new ForbiddenException('هذه القناة لطاقم الرحلة والتشغيل فقط');
    return trip;
  }

  /** Operations staff (radio users who run or staff trips) may join any trip's channel from the operations board. */
  private runsTrips(actor: { permissions: string[] }) {
    return actor.permissions.includes('radio.use') && ['trips.start', 'trips.manage', 'trips.crew'].some((key) => actor.permissions.includes(key));
  }

  /** One trip's channel asked for by name (the operations board tunes to it), when it is on the air. */
  private async requestedTrip(actor: RadioActor, tripId: string) {
    const trip = await this.tripAccess(actor, tripId);
    if (trip.arrivalTime && trip.arrivalTime.getTime() < Date.now() - TRIP_AFTER_ARRIVAL_MS) throw new ForbiddenException('انتهت قناة هذه الرحلة');
    return { room: tripRoom(trip.id), kind: 'TRIP' as const, id: trip.id, ...tripLabel(trip), canTalk: true, adminOnly: false };
  }

  /** Who may hear a room, and talk on it; throws when they may not hear it. */
  async resolveRoom(actor: RadioActor, room: string) {
    if (actor.role === 'PASSENGER') throw new ForbiddenException('اللاسلكي للموظفين فقط');
    const parsed = parseRoom(room);
    if (!parsed) throw new BadRequestException('قناة غير صحيحة');
    if ('tripId' in parsed) {
      const trip = await this.tripAccess(actor, parsed.tripId);
      return { room, tripId: trip.id, channelId: null, ...tripLabel(trip), canTalk: true, arrivalTime: trip.arrivalTime };
    }
    const channel = await this.prisma.radioChannel.findUnique({
      where: { id: parsed.channelId },
      include: { members: { where: { userId: actor.userId }, select: { status: true, canTalk: true } } },
    });
    if (!channel) throw new NotFoundException('القناة غير موجودة');
    const access = this.accessOf(channel, actor, channel.members[0]);
    if (!access.canListen) throw new ForbiddenException('لا تملك صلاحية هذه القناة');
    return { room, tripId: null, channelId: channel.id, name: channel.name, subtitle: channel.description ?? '', canTalk: access.canTalk, arrivalTime: null };
  }

  /** The channels this employee hears now, trips first, with the invitations waiting for an answer. */
  async channels(actor: RadioActor, tripId?: string) {
    if (actor.role === 'PASSENGER') throw new ForbiddenException('اللاسلكي للموظفين فقط');
    const config = radioConfig();
    // A trip asked for by the operations board joins the list even when the employee is not its crew.
    let tripError: string | null = null;
    const extra = tripId
      ? await this.requestedTrip(actor, tripId).catch((err) => {
          tripError = err instanceof Error ? err.message : String(err);
          return null;
        })
      : null;
    const [channels, trips, invites] = await Promise.all([
      this.prisma.radioChannel.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        include: { members: { where: { userId: actor.userId }, select: { status: true, canTalk: true } }, branch: { select: { name: true } } },
      }),
      this.runningTrips(actor),
      this.prisma.radioChannelMember.findMany({
        where: { userId: actor.userId, status: 'INVITED', channel: { isActive: true } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, createdAt: true, channel: { select: { id: true, name: true, description: true } } },
      }),
    ]);

    const list = [
      ...(extra && !trips.some((trip) => trip.id === extra.id) ? [extra] : []),
      ...trips.map((trip) => ({ room: tripRoom(trip.id), kind: 'TRIP' as const, id: trip.id, ...tripLabel(trip), canTalk: true, adminOnly: false })),
      ...channels.flatMap((channel) => {
        const access = this.accessOf(channel, actor, channel.members[0]);
        if (!access.canListen) return [];
        return [{
          room: channelRoom(channel.id),
          kind: channel.kind,
          id: channel.id,
          name: channel.name,
          subtitle: channel.description ?? channel.branch?.name ?? '',
          canTalk: access.canTalk,
          adminOnly: channel.adminOnly,
        }];
      }),
    ];
    // Emergency stays at the end of the bar, where the design puts it, whatever its order in the panel.
    list.sort((a, b) => Number(a.kind === 'EMERGENCY') - Number(b.kind === 'EMERGENCY'));

    const last = list.length
      ? await this.prisma.radioTransmission.groupBy({ by: ['room'], where: { room: { in: list.map((item) => item.room) } }, _max: { startedAt: true } })
      : [];
    const lastAt = new Map(last.map((row) => [row.room, row._max.startedAt]));

    return {
      available: !!config,
      /** Whether the account holds the radio permission at all, so an empty list can say why. */
      canUse: this.manages(actor) || actor.permissions.includes('radio.use'),
      url: config?.url ?? null,
      recording: !!config?.recording,
      channels: list.map((item) => ({ ...item, lastAt: lastAt.get(item.room) ?? null })),
      /** Why the trip asked for could not be added (not allowed, or its channel is off the air). */
      tripError,
      invites: invites.map((invite) => ({ id: invite.id, invitedAt: invite.createdAt, channelId: invite.channel.id, name: invite.channel.name, description: invite.channel.description })),
    };
  }

  /** A short-lived LiveKit token for one room: talking is granted only to those allowed to talk there. */
  async token(actor: RadioActor, room: string) {
    const config = radioConfig();
    if (!config) throw new ServiceUnavailableException('اللاسلكي غير مفعّل على السيرفر بعد');
    const target = await this.resolveRoom(actor, room);
    if (target.arrivalTime && target.arrivalTime.getTime() < Date.now() - TRIP_AFTER_ARRIVAL_MS) throw new ForbiddenException('انتهت قناة هذه الرحلة');

    const token = new AccessToken(config.apiKey, config.apiSecret, {
      identity: actor.userId,
      name: actor.name ?? '',
      ttl: TOKEN_TTL,
      metadata: JSON.stringify({ role: actor.role }),
    });
    token.addGrant({
      roomJoin: true,
      room,
      canSubscribe: true,
      canPublish: target.canTalk,
      canPublishSources: target.canTalk ? [TrackSource.MICROPHONE] : [],
      canPublishData: false,
      canUpdateOwnMetadata: false,
    });
    // The listener joins the room before anyone talks, so the first transmission is recorded too.
    this.recorder.ensure(room).catch((err) => this.logger.warn(`recorder could not join ${room}: ${err?.message ?? err}`));
    return { url: config.url, token: await token.toJwt(), room, name: target.name, canTalk: target.canTalk };
  }

  /** The recent transmissions of a room, newest first, without their audio. */
  async log(actor: RadioActor, room: string, before?: string) {
    await this.resolveRoom(actor, room);
    const config = radioConfig();
    const since = new Date(Date.now() - (config?.retentionDays ?? 14) * 24 * HOUR_MS);
    const beforeDate = before ? new Date(before) : null;
    const rows = await this.prisma.radioTransmission.findMany({
      where: { room, startedAt: { gte: since, ...(beforeDate && !Number.isNaN(beforeDate.getTime()) ? { lt: beforeDate } : {}) } },
      orderBy: { startedAt: 'desc' },
      take: LOG_PAGE,
      select: { id: true, speakerId: true, speakerName: true, startedAt: true, durationMs: true, audio: { select: { size: true } } },
    });
    return rows.map(({ audio, ...row }) => ({ ...row, hasAudio: !!audio, mine: row.speakerId === actor.userId }));
  }

  async audio(actor: RadioActor, transmissionId: string) {
    const transmission = await this.prisma.radioTransmission.findUnique({ where: { id: transmissionId }, select: { room: true, audio: true } });
    if (!transmission?.audio) throw new NotFoundException('التسجيل غير موجود');
    await this.resolveRoom(actor, transmission.room);
    return transmission.audio;
  }

  async answerInvite(actor: RadioActor, inviteId: string, accept: boolean) {
    const invite = await this.prisma.radioChannelMember.findFirst({ where: { id: inviteId, userId: actor.userId, status: 'INVITED' } });
    if (!invite) throw new NotFoundException('الدعوة غير موجودة');
    if (accept) await this.prisma.radioChannelMember.update({ where: { id: invite.id }, data: { status: 'ACTIVE', respondedAt: new Date() } });
    else await this.prisma.radioChannelMember.delete({ where: { id: invite.id } });
    return { ok: true };
  }

  // ───────────────────────────── the panel ─────────────────────────────

  async adminChannels() {
    const channels = await this.prisma.radioChannel.findMany({
      orderBy: [{ kind: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: {
        branch: { select: { id: true, name: true } },
        members: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, status: true, canTalk: true, createdAt: true, user: { select: { id: true, name: true, phone: true, branch: { select: { name: true } } } } },
        },
      },
    });
    return channels.map((channel) => ({ ...channel, room: channelRoom(channel.id) }));
  }

  private async validated(input: ChannelInput, creating: boolean) {
    const data: Prisma.RadioChannelUncheckedUpdateInput = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 60) throw new BadRequestException('اسم القناة مطلوب (60 حرفًا على الأكثر)');
      data.name = name;
    } else if (creating) throw new BadRequestException('اسم القناة مطلوب');
    if (input.description !== undefined) data.description = input.description?.trim().slice(0, 200) || null;
    if (input.permissions !== undefined) {
      const unknown = input.permissions.filter((permission) => !(ALL_PERMISSIONS as string[]).includes(permission));
      if (unknown.length) throw new BadRequestException(`صلاحيات غير معروفة: ${unknown.join('، ')}`);
      data.permissions = [...new Set(input.permissions)];
    }
    if (input.branchId !== undefined) {
      if (input.branchId) {
        const branch = await this.prisma.branch.findUnique({ where: { id: input.branchId }, select: { id: true } });
        if (!branch) throw new BadRequestException('الفرع غير موجود');
      }
      data.branchId = input.branchId || null;
    }
    if (input.adminOnly !== undefined) data.adminOnly = !!input.adminOnly;
    if (input.listenOnly !== undefined) data.listenOnly = !!input.listenOnly;
    if (input.isActive !== undefined) data.isActive = !!input.isActive;
    if (input.sortOrder !== undefined) data.sortOrder = Math.trunc(Number(input.sortOrder) || 0);
    return data;
  }

  async createChannel(actor: RadioActor, input: ChannelInput) {
    const data = await this.validated(input, true);
    return this.prisma.radioChannel.create({ data: { ...(data as Prisma.RadioChannelUncheckedCreateInput), createdById: actor.userId } });
  }

  async updateChannel(id: string, input: ChannelInput) {
    const channel = await this.prisma.radioChannel.findUnique({ where: { id } });
    if (!channel) throw new NotFoundException('القناة غير موجودة');
    const data = await this.validated(input, false);
    // The emergency channel is everyone's: it can be renamed, never narrowed or switched off.
    if (channel.kind === 'EMERGENCY') {
      delete data.adminOnly;
      delete data.permissions;
      delete data.branchId;
      delete data.listenOnly;
      delete data.isActive;
    }
    const updated = await this.prisma.radioChannel.update({ where: { id }, data });
    await this.enforceRoom(channelRoom(id));
    return updated;
  }

  async deleteChannel(id: string) {
    const channel = await this.prisma.radioChannel.findUnique({ where: { id }, select: { kind: true } });
    if (!channel) throw new NotFoundException('القناة غير موجودة');
    if (channel.kind === 'EMERGENCY') throw new BadRequestException('لا يمكن حذف قناة الطوارئ');
    await this.prisma.radioChannel.delete({ where: { id } });
    await this.closeRoom(channelRoom(id));
    return { ok: true };
  }

  /** What the channel form offers: the permission groups (to choose who hears) and the branches (to limit it to one). */
  async formOptions() {
    const branches = await this.prisma.branch.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } });
    return { permissionGroups: PERMISSION_GROUPS.map((group) => ({ title: group.title, items: group.items.map((item) => ({ key: item.key, label: item.label })) })), branches };
  }

  /** Employees to add or invite, searched by name or phone. */
  async searchStaff(search: string) {
    const term = search.trim();
    return this.prisma.user.findMany({
      where: {
        role: { not: 'PASSENGER' },
        blockedAt: null,
        ...(term ? { OR: [{ name: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] } : {}),
      },
      orderBy: { name: 'asc' },
      take: 20,
      select: { id: true, name: true, phone: true, branch: { select: { name: true } } },
    });
  }

  /** Adds an employee to a channel at once, or invites them to accept from the app. */
  async addMember(actor: RadioActor, channelId: string, input: { userId?: string; invite?: boolean; canTalk?: boolean }) {
    const channel = await this.prisma.radioChannel.findUnique({ where: { id: channelId } });
    if (!channel) throw new NotFoundException('القناة غير موجودة');
    if (channel.kind === 'EMERGENCY') throw new BadRequestException('قناة الطوارئ يسمعها كل مستخدمي اللاسلكي، لا تحتاج أعضاء');
    const user = input.userId ? await this.prisma.user.findUnique({ where: { id: input.userId }, select: { id: true, role: true, blockedAt: true } }) : null;
    if (!user || user.role === 'PASSENGER' || user.blockedAt) throw new BadRequestException('الموظف غير موجود أو موقوف');

    const status = input.invite ? 'INVITED' : 'ACTIVE';
    const existing = await this.prisma.radioChannelMember.findUnique({ where: { channelId_userId: { channelId, userId: user.id } } });
    if (existing?.status === 'ACTIVE' && status === 'INVITED') throw new BadRequestException('الموظف عضو في القناة بالفعل');
    const member = await this.prisma.radioChannelMember.upsert({
      where: { channelId_userId: { channelId, userId: user.id } },
      create: { channelId, userId: user.id, status, canTalk: input.canTalk ?? true, addedById: actor.userId, respondedAt: status === 'ACTIVE' ? new Date() : null },
      update: { status, canTalk: input.canTalk ?? existing?.canTalk ?? true, addedById: actor.userId, ...(status === 'ACTIVE' ? { respondedAt: new Date() } : {}) },
    });
    if (existing?.status !== status) {
      await this.notifications
        .toUser(this.prisma, status === 'INVITED' ? 'STAFF_RADIO_INVITE' : 'STAFF_RADIO_ADDED', user.id, { channelName: channel.name, senderName: actor.name ?? '' })
        .catch((err) => this.logger.warn(`radio member notification failed: ${err?.message ?? err}`));
    }
    return member;
  }

  async updateMember(channelId: string, memberId: string, input: { canTalk?: boolean }) {
    const member = await this.prisma.radioChannelMember.findFirst({ where: { id: memberId, channelId } });
    if (!member) throw new NotFoundException('العضو غير موجود');
    const updated = await this.prisma.radioChannelMember.update({ where: { id: memberId }, data: { canTalk: !!input.canTalk } });
    await this.enforceRoom(channelRoom(channelId));
    return updated;
  }

  async removeMember(channelId: string, memberId: string) {
    const member = await this.prisma.radioChannelMember.findFirst({ where: { id: memberId, channelId } });
    if (!member) throw new NotFoundException('العضو غير موجود');
    await this.prisma.radioChannelMember.delete({ where: { id: memberId } });
    await this.enforceRoom(channelRoom(channelId));
    return { ok: true };
  }

  // ───────────────────────────── the voice server ─────────────────────────────

  private roomService() {
    const config = radioConfig();
    return config ? new RoomServiceClient(config.host, config.apiKey, config.apiSecret) : null;
  }

  /**
   * After a channel or a membership changes, puts out of the room whoever may no longer hear it, and those who may no
   * longer talk (they join again, now with a token that cannot talk). Tokens alone would let them stay until they expire.
   */
  private async enforceRoom(room: string) {
    const service = this.roomService();
    const parsed = parseRoom(room);
    if (!service || !parsed || !('channelId' in parsed)) return;
    try {
      const participants = await service.listParticipants(room);
      const people = participants.filter((participant) => participant.identity !== RECORDER_IDENTITY);
      if (!people.length) return;
      const channel = await this.prisma.radioChannel.findUnique({ where: { id: parsed.channelId } });
      const users = await this.prisma.user.findMany({
        where: { id: { in: people.map((participant) => participant.identity) } },
        select: {
          id: true,
          role: true,
          branchId: true,
          blockedAt: true,
          extraPermissions: true,
          revokedPermissions: true,
          canSupervise: true,
          canDrive: true,
          rank: { select: { permissions: true, canSupervise: true, canDrive: true, job: { select: { permissions: true } } } }, extraRanks: EXTRA_RANKS_SELECT,
          radioMemberships: { where: { channelId: parsed.channelId }, select: { status: true, canTalk: true } },
        },
      });
      const byId = new Map(users.map((user) => [user.id, user]));
      for (const participant of people) {
        const user = byId.get(participant.identity);
        const access = channel && user && !user.blockedAt ? this.accessOf(channel, { permissions: permissionsOf(user), branchId: user.branchId }, user.radioMemberships[0]) : NO_ACCESS;
        const mayPublish = !!participant.permission?.canPublish;
        if (!access.canListen || (mayPublish && !access.canTalk)) await service.removeParticipant(room, participant.identity).catch(() => undefined);
      }
    } catch (err: any) {
      // The room may simply not exist (nobody connected): nothing to enforce.
      if (!/not found|404/i.test(String(err?.message ?? err))) this.logger.warn(`could not enforce ${room}: ${err?.message ?? err}`);
    }
  }

  private async closeRoom(room: string) {
    const service = this.roomService();
    if (!service) return;
    await service.deleteRoom(room).catch(() => undefined);
  }
}
