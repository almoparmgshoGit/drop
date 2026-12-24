import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { NotificationsService } from '../../common/services/notifications.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { PrismaService } from '../../common/services/prisma.service';
import { SERVICE_SELECT } from '../../common/utils/services.util';
import { typeOfBus } from '../../common/utils/vehicle-types.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { JwtStrategy } from '../auth/jwt.strategy';
import { mapLinkOf } from '../trip-followup/followup.util';
import { CreateContactMessageDto, ListContactMessagesQuery, ReorderFaqDto, SaveFaqItemDto, UpdateContactMessageDto, UpdateFaqItemDto, SaveWebsiteContentDto } from './website.dto';
import { mergeWebsiteSettings, SaveWebsiteSettingsDto, WEBSITE_SETTINGS_DEFAULTS, WEBSITE_SETTINGS_KEY, type WebsiteSettings } from './website-settings';

const FAQ_SELECT = { id: true, category: true, question: true, answer: true, sortOrder: true } satisfies Prisma.FaqItemSelect;

/** CT-12: the number the customer quotes when they call about their message. */
export const contactReference = (number: number) => `CT-${number}`;

/** The Setting row holding the website's «من نحن», licences, services and fixed photos as one JSON document. */
const CONTENT_KEY = 'website.content';
/** How long the website's figures are kept before they are counted again. */
const FACTS_TTL_MS = 5 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const VEHICLE_WORD = { BUS: 'حافلة', MINIBUS: 'ميني باص', VAN: 'فان' } as const;

export type WebsiteFacts = {
  /** Outbound trips on sale leaving in the coming seven days. */
  weeklyTrips: number;
  /** Vehicles in service, those in maintenance included. */
  vehicles: number;
  /** Travellers on the trips that have ended, no-shows left out; a round trip counts its traveller once. */
  travellersServed: number;
  fleet: { name: string; kind: string; seatCount: number; count: number; image: string | null; services: { id: string; name: string; icon: string | null }[] }[];
};

const EMPTY_CONTENT: SaveWebsiteContentDto = { about: {}, licences: [], services: [], photos: {} };

/** The FAQ page, the contact form and the branches list of the customer website. */
@Injectable()
export class WebsiteService {
  private readonly logger = new Logger(WebsiteService.name);

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private jwt: JwtService,
    private jwtStrategy: JwtStrategy,
    private appSettings: AppSettingsService,
    private config: ConfigService,
  ) {}

  // ─── FAQ ───

  publishedFaq() {
    return this.prisma.faqItem.findMany({ where: { isPublished: true }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], select: FAQ_SELECT });
  }

  allFaq() {
    return this.prisma.faqItem.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], select: { ...FAQ_SELECT, isPublished: true, updatedAt: true } });
  }

  async createFaq(dto: SaveFaqItemDto) {
    // A new question goes to the end unless placed.
    const sortOrder = dto.sortOrder ?? ((await this.prisma.faqItem.aggregate({ _max: { sortOrder: true } }))._max.sortOrder ?? -1) + 1;
    return this.prisma.faqItem.create({ data: { ...dto, sortOrder }, select: { ...FAQ_SELECT, isPublished: true, updatedAt: true } });
  }

  async updateFaq(id: string, dto: UpdateFaqItemDto) {
    const found = await this.prisma.faqItem.findUnique({ where: { id }, select: { id: true } });
    if (!found) throw new NotFoundException('السؤال غير موجود');
    return this.prisma.faqItem.update({ where: { id }, data: dto, select: { ...FAQ_SELECT, isPublished: true, updatedAt: true } });
  }

  async reorderFaq(dto: ReorderFaqDto) {
    await this.prisma.$transaction(dto.items.map((item) => this.prisma.faqItem.updateMany({ where: { id: item.id }, data: { sortOrder: item.sortOrder } })));
    return this.allFaq();
  }

  async deleteFaq(id: string) {
    await this.prisma.faqItem.deleteMany({ where: { id } });
    return { success: true };
  }

  // ─── Contact form ───

  /** The signed-in customer behind the request, when it carries a valid token; anyone else writes as a guest. */
  private async optionalUserId(authorization: string | undefined) {
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return null;
    try {
      const payload = await this.jwt.verifyAsync(token, { algorithms: ['HS256'] });
      const user = await this.jwtStrategy.userFor(payload);
      return user.userId;
    } catch {
      return null;
    }
  }

  async createContact(dto: CreateContactMessageDto, authorization: string | undefined) {
    const { contact, pages } = await this.websiteSettings();
    if (!contact.form || !pages.contact.enabled) throw new ForbiddenException('نموذج الرسائل متوقف حاليًا، تواصل معنا بالهاتف أو واتساب');
    const userId = await this.optionalUserId(authorization);
    const message = await this.prisma.contactMessage.create({
      data: { name: dto.name, phone: normalizeSaudiPhone(dto.phone), subject: dto.subject, message: dto.message, userId },
      select: { id: true, number: true, name: true, phone: true, subject: true },
    });
    try {
      await this.notifications.toStaff(this.prisma, 'STAFF_CONTACT_MESSAGE', ['website.messages'], { customerName: message.name, customerPhone: message.phone, message: message.subject });
    } catch (err) {
      // The message is saved and waits in the inbox whatever happens to the notification.
      this.logger.error(`Could not notify staff of contact message ${message.id}: ${(err as Error).message}`);
    }
    return { success: true as const, reference: contactReference(message.number) };
  }

  async listContact(query: ListContactMessagesQuery) {
    const q = query.q?.trim();
    const digits = q?.replace(/\D/g, '');
    const number = q?.match(/^(?:CT-)?(\d+)$/i)?.[1];
    const where: Prisma.ContactMessageWhereInput = {
      ...(query.status && { status: query.status }),
      ...(q && {
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { subject: { contains: q, mode: 'insensitive' } },
          ...(digits && digits.length >= 3 ? [{ phone: { contains: digits.replace(/^0/, '') } }] : []),
          ...(number && Number(number) <= 2_147_483_647 ? [{ number: Number(number) }] : []),
        ],
      }),
    };
    const [rows, unhandled] = await Promise.all([
      this.prisma.contactMessage.findMany({ where, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take: 300 }),
      this.prisma.contactMessage.count({ where: { status: 'NEW' } }),
    ]);
    return { counts: { new: unhandled }, items: rows.map((row) => ({ ...row, reference: contactReference(row.number) })) };
  }

  async contactCounts() {
    return { new: await this.prisma.contactMessage.count({ where: { status: 'NEW' } }) };
  }

  async updateContact(actor: { userId: string; name?: string | null }, id: string, dto: UpdateContactMessageDto) {
    const found = await this.prisma.contactMessage.findUnique({ where: { id }, select: { id: true } });
    if (!found) throw new NotFoundException('الرسالة غير موجودة');
    const handled = dto.status === 'HANDLED';
    const row = await this.prisma.contactMessage.update({
      where: { id },
      data: {
        status: dto.status,
        ...(dto.staffNote !== undefined && { staffNote: dto.staffNote }),
        handledById: handled ? actor.userId : null,
        handledByName: handled ? actor.name ?? null : null,
        handledAt: handled ? new Date() : null,
      },
    });
    return { ...row, reference: contactReference(row.number) };
  }

  // ─── Branches ───

  async publicBranches() {
    const branches = await this.prisma.branch.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, city: true, district: true, address: true, workingHours: true, phone: true, whatsapp: true, lat: true, lng: true, mapUrl: true },
    });
    // Without a link of its own, a branch placed on the map gets one to its coordinates.
    return branches.map((branch) => ({ ...branch, mapUrl: branch.mapUrl ?? (branch.lat !== null && branch.lng !== null ? mapLinkOf({ lat: branch.lat, lng: branch.lng }) : null) }));
  }

  // ---------------------------------------------------------------- website figures

  private factsCache: { at: number; value: Promise<WebsiteFacts> } | null = null;

  /** Counted from the records, never typed: kept a few minutes since every visitor of «من نحن» and «خدماتنا» reads them. */
  websiteFacts(): Promise<WebsiteFacts> {
    if (this.factsCache && Date.now() - this.factsCache.at < FACTS_TTL_MS) return this.factsCache.value;
    const entry = { at: Date.now(), value: this.countFacts() };
    this.factsCache = entry;
    entry.value.catch(() => {
      if (this.factsCache === entry) this.factsCache = null;
    });
    return entry.value;
  }

  private async countFacts(): Promise<WebsiteFacts> {
    const now = new Date();
    const [weeklyTrips, travellersServed, buses, types] = await Promise.all([
      this.prisma.trip.count({
        where: { tripStatus: 'PUBLISHED', reverseOfTripId: null, convoyLeadId: null, departureTime: { gte: now, lt: new Date(now.getTime() + WEEK_MS) } },
      }),
      this.prisma.bookingPassenger.count({
        where: {
          cancelled: false,
          booking: { status: { in: ['CONFIRMED', 'BOARDED'] }, trip: { tripStatus: { in: ['PUBLISHED', 'COMPLETED'] }, reverseOfTripId: null, arrivalTime: { lt: now } } },
          OR: [{ ticket: null }, { ticket: { noShowAt: null } }],
        },
      }),
      this.prisma.bus.findMany({
        where: { status: { not: 'INACTIVE' } },
        orderBy: { createdAt: 'asc' },
        select: { kind: true, seatCount: true, vehicleTypeId: true, imageUrl: true, services: SERVICE_SELECT },
      }),
      this.appSettings.vehicleTypes(),
    ]);
    const fleet = new Map<string, WebsiteFacts['fleet'][number]>();
    for (const bus of buses) {
      const name = typeOfBus(bus, types)?.name ?? `${VEHICLE_WORD[bus.kind]} ${bus.seatCount} راكب`;
      const services = bus.services.map((row) => row.service);
      const row = fleet.get(name);
      if (!row) {
        fleet.set(name, { name, kind: bus.kind, seatCount: bus.seatCount, count: 1, image: bus.imageUrl, services });
        continue;
      }
      row.count += 1;
      row.image ??= bus.imageUrl;
      // A type promises only what every vehicle of it has.
      row.services = row.services.filter((service) => services.some((other) => other.id === service.id));
    }
    return { weeklyTrips, vehicles: buses.length, travellersServed, fleet: [...fleet.values()].sort((a, b) => b.seatCount - a.seatCount) };
  }

  // ---------------------------------------------------------------- website content

  /** «من نحن», licences, «خدماتنا» and the fixed photos, as the panel saved them (empty until first saved). */
  async websiteContent(): Promise<SaveWebsiteContentDto> {
    const row = await this.prisma.setting.findUnique({ where: { key: CONTENT_KEY } });
    if (!row) return EMPTY_CONTENT;
    try {
      return { ...EMPTY_CONTENT, ...JSON.parse(row.value) };
    } catch {
      return EMPTY_CONTENT;
    }
  }

  async saveWebsiteContent(dto: SaveWebsiteContentDto) {
    const value = JSON.stringify({ about: dto.about ?? {}, licences: dto.licences ?? [], services: dto.services ?? [], photos: dto.photos ?? {} });
    await this.prisma.setting.upsert({ where: { key: CONTENT_KEY }, create: { key: CONTENT_KEY, value }, update: { value } });
    return this.websiteContent();
  }

  // ---------------------------------------------------------------- website settings

  /** إعدادات الموقع as saved, over the defaults. */
  async websiteSettings(): Promise<WebsiteSettings> {
    const row = await this.prisma.setting.findUnique({ where: { key: WEBSITE_SETTINGS_KEY } });
    if (!row) return mergeWebsiteSettings(null);
    try {
      return mergeWebsiteSettings(JSON.parse(row.value));
    } catch {
      return mergeWebsiteSettings(null);
    }
  }

  /** For the panel: the settings, the defaults behind «استعادة الأصل», and where the website is (when the server knows). */
  async staffWebsiteSettings() {
    return { settings: await this.websiteSettings(), defaults: WEBSITE_SETTINGS_DEFAULTS, siteUrl: this.config.get<string>('PUBLIC_WEB_URL')?.trim().replace(/\/+$/, '') || null };
  }

  /** Saves the sections sent and keeps the others, so two people editing different tabs do not undo each other. */
  async saveWebsiteSettings(dto: SaveWebsiteSettingsDto) {
    const current = await this.websiteSettings();
    const given = (value: object) => Object.fromEntries(Object.entries(value).filter(([, row]) => row !== undefined && row !== null));
    const next = mergeWebsiteSettings({ ...current, ...given(dto), pages: { ...current.pages, ...given(dto.pages ?? {}) } });
    const value = JSON.stringify(next);
    await this.prisma.setting.upsert({ where: { key: WEBSITE_SETTINGS_KEY }, create: { key: WEBSITE_SETTINGS_KEY, value }, update: { value } });
    return this.staffWebsiteSettings();
  }
}

