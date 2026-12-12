import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { JwtStrategy } from '../auth/jwt.strategy';
import { mapLinkOf } from '../trip-followup/followup.util';
import { CreateContactMessageDto, ListContactMessagesQuery, ReorderFaqDto, SaveFaqItemDto, UpdateContactMessageDto, UpdateFaqItemDto, SaveWebsiteContentDto } from './website.dto';

const FAQ_SELECT = { id: true, category: true, question: true, answer: true, sortOrder: true } satisfies Prisma.FaqItemSelect;

/** CT-12: the number the customer quotes when they call about their message. */
export const contactReference = (number: number) => `CT-${number}`;

/** The Setting row holding the website's «من نحن», licences, services and fixed photos as one JSON document. */
const CONTENT_KEY = 'website.content';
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
      const user = await this.jwtStrategy.validate(payload);
      return user.userId;
    } catch {
      return null;
    }
  }

  async createContact(dto: CreateContactMessageDto, authorization: string | undefined) {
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
}

