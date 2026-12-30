import { BadRequestException, Body, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, PartialType } from '@nestjs/swagger';
import { BookingStatus, Prisma, RoomType } from '@prisma/client';
import { IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { Transform } from 'class-transformer';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { PrismaService } from '../../common/services/prisma.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { seatLabel } from '../../common/utils/seat-label.util';

/**
 * What a room card can show. The trip number is left out on purpose: customers never see it (STAFF_ONLY_VARIABLES).
 * The examples fill the panel's preview.
 */
export const ROOM_CARD_VARIABLES = {
  passengerName: { label: 'اسم المسافر', example: 'محمد عبدالله الأحمد' },
  roomNumber: { label: 'رقم الغرفة', example: '305' },
  hotelName: { label: 'اسم الفندق', example: 'فندق النور' },
  hotelCity: { label: 'مدينة الفندق', example: 'مكة المكرمة' },
  roomType: { label: 'نوع الغرفة', example: 'غرفة مشتركة' },
  checkIn: { label: 'تاريخ الدخول', example: '12 ديسمبر 2026' },
  checkOut: { label: 'تاريخ الخروج', example: '15 ديسمبر 2026' },
  nights: { label: 'عدد الليالي', example: '3' },
  mealPlan: { label: 'الوجبات', example: 'إفطار' },
  bookingReference: { label: 'رقم الحجز', example: 'DH-48213' },
  seatNumber: { label: 'رقم المقعد', example: '14' },
  supervisorName: { label: 'اسم المشرف', example: 'سالم المشرف' },
  supervisorPhone: { label: 'جوال المشرف', example: '+966551234567' },
  roommates: { label: 'شركاء الغرفة', example: 'أحمد علي، خالد سعيد' },
} as const;
export type RoomCardVariable = keyof typeof ROOM_CARD_VARIABLES;
const VARIABLE_KEYS = Object.keys(ROOM_CARD_VARIABLES) as RoomCardVariable[];

const ROOM_TYPES: RoomType[] = ['PRIVATE', 'SHARED'];

/** Everyone in the room, for the card's guests list layer (usually on its back). */
export type RoomCardOccupant = { name: string; phone: string | null; seat: string | null; isSelf: boolean };

const MAX_ELEMENTS = 60;
const COLOR = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|transparent)$/;
/** guests: the room's guests list, one row per traveler in the room, drawn by the app from the card's occupants. */
const ELEMENT_TYPES = ['text', 'qr', 'image', 'shape', 'guests'] as const;
/** Every layer type the shared designer knows; barcode is for printed vouchers only (the app never draws it). */
const ALL_ELEMENT_TYPES = [...ELEMENT_TYPES, 'barcode'] as const;
const FONTS = ['kufi', 'plex'];
const ALIGNS = ['left', 'center', 'right'];
const FITS = ['contain', 'cover'];

const num = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const color = (value: unknown, fallback: string) => (typeof value === 'string' && COLOR.test(value) ? value : fallback);
const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => (options.includes(value as T) ? (value as T) : fallback);
const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');
/** Only the panel's own uploads, or an https address. */
export const imageUrl = (value: unknown) => (typeof value === 'string' && /^(\/trips\/images\/[\w-]+|https:\/\/\S+)$/.test(value) && value.length <= 300 ? value : null);

/** What another design (a printed voucher) allows: its layer types, the fields a code may carry, and its images. */
export type CleanOptions = { types?: readonly string[]; fields?: readonly string[]; image?: (value: unknown) => string | null };

/** «نص ثابت» on a printed design's layer (fixedMark in common/design-check.ts); a room card never carries one. */
export const fixedTextMark = (value: unknown) => (typeof value === 'string' && /^[0-9a-z]{1,8}-[0-9a-z]{1,8}$/.test(value) ? value : undefined);

/** Keeps only known keys with values in range, so a card saved from a bad request can never break the app that draws it. */
export function cleanElements(raw: unknown, options: CleanOptions = {}) {
  if (!Array.isArray(raw)) throw new BadRequestException('طبقات الكارت غير صالحة');
  if (raw.length > MAX_ELEMENTS) throw new BadRequestException(`الحد الأقصى ${MAX_ELEMENTS} طبقة في الكارت`);
  const types = (options.types ?? ELEMENT_TYPES) as readonly (typeof ALL_ELEMENT_TYPES)[number][];
  const fields: readonly string[] = options.fields ?? VARIABLE_KEYS;
  const defaultField = options.fields ? fields[0] : 'bookingReference';
  const image = options.image ?? imageUrl;
  return raw.map((item: any, index) => {
    const type = oneOf(item?.type, types, 'text');
    const base = {
      id: typeof item?.id === 'string' && /^[\w-]{1,40}$/.test(item.id) ? item.id : `el-${index}`,
      type,
      name: text(item?.name, 60) || undefined,
      x: num(item?.x, -1, 2, 0.1),
      y: num(item?.y, -1, 2, 0.1),
      w: num(item?.w, 0.01, 3, 0.5),
      h: num(item?.h, 0.005, 3, 0.1),
      rotation: num(item?.rotation, -360, 360, 0),
      opacity: num(item?.opacity, 0, 1, 1),
      hidden: item?.hidden === true || undefined,
      locked: item?.locked === true || undefined,
    };
    if (type === 'text') {
      return {
        ...base,
        fixedText: fixedTextMark(item?.fixedText),
        text: text(item?.text, 500),
        fontSize: num(item?.fontSize, 0.01, 0.4, 0.05),
        color: color(item?.color, '#FFFFFF'),
        fontWeight: item?.fontWeight === 'bold' ? 'bold' : 'normal',
        align: oneOf(item?.align, ALIGNS, 'center'),
        font: oneOf(item?.font, FONTS, 'kufi'),
        lineHeight: num(item?.lineHeight, 0.8, 3, 1.4),
        background: color(item?.background, 'transparent'),
        radius: num(item?.radius, 0, 0.5, 0),
      };
    }
    if (type === 'qr') {
      return {
        ...base,
        field: oneOf(item?.field, fields, defaultField),
        color: color(item?.color, '#0F2A5C'),
        background: color(item?.background, '#FFFFFF'),
      };
    }
    if (type === 'barcode') {
      return { ...base, field: oneOf(item?.field, fields, defaultField), color: color(item?.color, '#000000'), showText: item?.showText !== false };
    }
    if (type === 'image') {
      return { ...base, fixedText: fixedTextMark(item?.fixedText), src: image(item?.src), fit: oneOf(item?.fit, FITS, 'contain'), radius: num(item?.radius, 0, 0.5, 0) };
    }
    if (type === 'guests') {
      return {
        ...base,
        // What each row shows; the name always.
        showPhone: item?.showPhone !== false,
        showSeat: item?.showSeat === true,
        includeSelf: item?.includeSelf !== false,
        markSelf: item?.markSelf !== false,
        font: oneOf(item?.font, FONTS, 'plex'),
        fontSize: num(item?.fontSize, 0.01, 0.2, 0.042),
        align: oneOf(item?.align, ALIGNS, 'right'),
        color: color(item?.color, '#FFFFFF'),
        secondaryColor: color(item?.secondaryColor, '#C9D3E6'),
        accentColor: color(item?.accentColor, '#C49A4A'),
        rowBackground: color(item?.rowBackground, 'transparent'),
        radius: num(item?.radius, 0, 0.2, 0.03),
        gap: num(item?.gap, 0, 0.1, 0.02),
      };
    }
    return {
      ...base,
      fill: color(item?.fill, '#FFFFFF'),
      radius: num(item?.radius, 0, 0.5, 0),
      borderColor: color(item?.borderColor, 'transparent'),
      borderWidth: num(item?.borderWidth, 0, 0.05, 0),
    };
  });
}

/** The back as saved: its own background and layers, or null for the default back. */
export function cleanBack(raw: unknown) {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('ظهر الكارت غير صالح');
  const back = raw as Record<string, unknown>;
  return { background: color(back.background, '#0F2A5C'), backgroundImage: imageUrl(back.backgroundImage), elements: cleanElements(back.elements ?? []) };
}

/**
 * The back of a card whose design has none of its own: the room's guests in the front's colours, dark text on a
 * light card. The panel starts a custom back from the same layers (starterBack in durob-admin/lib/roomCard.ts); keep
 * the two in step.
 */
export function defaultBack(background: string) {
  const n = parseInt((/^#([0-9a-fA-F]{6})/.exec(background)?.[1] ?? '0F2A5C'), 16);
  const light = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 > 0.6;
  const ink = light ? '#0A1A3A' : '#FFFFFF';
  const soft = light ? '#475569' : '#C9D3E6';
  const gold = '#C49A4A';
  const base = { rotation: 0, opacity: 1 };
  return {
    background,
    backgroundImage: null,
    elements: [
      { ...base, id: 'back-frame', type: 'shape', name: 'إطار', x: 0.05, y: 0.04, w: 0.9, h: 0.92, fill: 'transparent', borderColor: gold, borderWidth: 0.004, radius: 0.05 },
      { ...base, id: 'back-title', type: 'text', name: 'العنوان', text: 'نزلاء الغرفة', x: 0.1, y: 0.07, w: 0.8, h: 0.07, fontSize: 0.055, color: gold, fontWeight: 'bold', align: 'center', font: 'kufi', lineHeight: 1.4, background: 'transparent', radius: 0 },
      { ...base, id: 'back-room', type: 'text', text: 'غرفة {{roomNumber}} · {{roomType}}', x: 0.1, y: 0.14, w: 0.8, h: 0.05, fontSize: 0.036, color: ink, fontWeight: 'bold', align: 'center', font: 'plex', lineHeight: 1.4, background: 'transparent', radius: 0 },
      { ...base, id: 'back-hotel', type: 'text', text: '{{hotelName}}', x: 0.1, y: 0.19, w: 0.8, h: 0.05, fontSize: 0.034, color: soft, fontWeight: 'normal', align: 'center', font: 'plex', lineHeight: 1.4, background: 'transparent', radius: 0 },
      { ...base, id: 'back-line', type: 'shape', name: 'خط فاصل', x: 0.15, y: 0.26, w: 0.7, h: 0.003, fill: gold, radius: 0, borderColor: 'transparent', borderWidth: 0, opacity: 0.6 },
      {
        ...base,
        id: 'back-guests',
        type: 'guests',
        name: 'قائمة نزلاء الغرفة',
        x: 0.1,
        y: 0.3,
        w: 0.8,
        h: 0.6,
        showPhone: true,
        showSeat: false,
        includeSelf: true,
        markSelf: true,
        font: 'plex',
        fontSize: 0.042,
        align: 'right',
        color: ink,
        secondaryColor: soft,
        accentColor: gold,
        rowBackground: light ? '#0A1A3A0F' : '#FFFFFF1F',
        radius: 0.03,
        gap: 0.02,
      },
    ],
  };
}

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

class CreateRoomCardDto {
  @trimmed() @IsString() @Length(2, 80) name: string;
  /** null or missing: the general design. */
  @IsOptional() @IsString() hotelId?: string | null;
  /** null or missing: for both private and shared rooms. */
  @IsOptional() @IsIn(ROOM_TYPES) roomType?: RoomType | null;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsNumber() @Min(0.3) @Max(3) ratio?: number;
  @IsOptional() @IsString() @Matches(COLOR) background?: string;
  @IsOptional() @IsString() @MaxLength(300) backgroundImage?: string | null;
  @IsOptional() @IsArray() elements?: unknown[];
  /** The card's back ({ background, backgroundImage, elements }); null for the default back. */
  @IsOptional() back?: unknown;
}

class UpdateRoomCardDto extends PartialType(CreateRoomCardDto) {}

const TEMPLATE_SELECT = {
  id: true,
  name: true,
  hotelId: true,
  roomType: true,
  isActive: true,
  ratio: true,
  background: true,
  backgroundImage: true,
  elements: true,
  back: true,
  updatedByName: true,
  updatedAt: true,
  hotel: { select: { id: true, name: true } },
} satisfies Prisma.RoomCardTemplateSelect;

/** What the app needs to draw a card. */
const PUBLIC_TEMPLATE_SELECT = { id: true, ratio: true, background: true, backgroundImage: true, elements: true, back: true } satisfies Prisma.RoomCardTemplateSelect;

const ACTIVE_STATUSES = ['CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'];
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** A stay's date as the hotel wrote it, read as a calendar day. */
const formatDay = (date: Date) =>
  new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);

@Injectable()
export class RoomCardsService {
  constructor(private prisma: PrismaService, private appSettings: AppSettingsService) {}

  variables() {
    return VARIABLE_KEYS.map((key) => ({ key, ...ROOM_CARD_VARIABLES[key] }));
  }

  list() {
    return this.prisma.roomCardTemplate.findMany({ orderBy: [{ hotelId: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'desc' }], select: TEMPLATE_SELECT });
  }

  async get(id: string) {
    const template = await this.prisma.roomCardTemplate.findUnique({ where: { id }, select: TEMPLATE_SELECT });
    if (!template) throw new NotFoundException('التصميم غير موجود');
    return template;
  }

  private async authorName(userId: string) {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? null;
  }

  private async assertHotel(hotelId: string | null | undefined) {
    if (!hotelId) return;
    if (!(await this.prisma.hotel.findUnique({ where: { id: hotelId }, select: { id: true } }))) throw new BadRequestException('الفندق غير موجود');
  }

  private data(dto: UpdateRoomCardDto) {
    return {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.ratio !== undefined && { ratio: dto.ratio }),
      ...(dto.background !== undefined && { background: dto.background }),
      ...(dto.backgroundImage !== undefined && { backgroundImage: imageUrl(dto.backgroundImage) }),
      ...(dto.elements !== undefined && { elements: cleanElements(dto.elements) as Prisma.InputJsonValue }),
      ...(dto.back !== undefined && { back: (cleanBack(dto.back) as Prisma.InputJsonValue | null) ?? Prisma.DbNull }),
    };
  }

  /** Turning a design on turns off the other one for the same hotel (or the other general one) and the same room type. */
  private async deactivateOthers(tx: Prisma.TransactionClient, hotelId: string | null, roomType: RoomType | null, exceptId: string) {
    await tx.roomCardTemplate.updateMany({ where: { hotelId, roomType, isActive: true, id: { not: exceptId } }, data: { isActive: false } });
  }

  async create(actor: { userId: string }, dto: CreateRoomCardDto) {
    await this.assertHotel(dto.hotelId);
    const updatedByName = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.roomCardTemplate.create({
        data: {
          ...this.data(dto),
          name: dto.name,
          hotelId: dto.hotelId || null,
          roomType: dto.roomType || null,
          isActive: !!dto.isActive,
          elements: cleanElements(dto.elements ?? []) as Prisma.InputJsonValue,
          updatedByName,
        },
        select: { id: true },
      });
      if (dto.isActive) await this.deactivateOthers(tx, dto.hotelId || null, dto.roomType || null, row.id);
      return tx.roomCardTemplate.findUniqueOrThrow({ where: { id: row.id }, select: TEMPLATE_SELECT });
    });
  }

  async update(actor: { userId: string }, id: string, dto: UpdateRoomCardDto) {
    const current = await this.get(id);
    if (dto.hotelId !== undefined) await this.assertHotel(dto.hotelId);
    const hotelId = dto.hotelId !== undefined ? dto.hotelId || null : current.hotelId;
    const roomType = dto.roomType !== undefined ? dto.roomType || null : current.roomType;
    const isActive = dto.isActive ?? current.isActive;
    const updatedByName = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      await tx.roomCardTemplate.update({ where: { id }, data: { ...this.data(dto), hotelId, roomType, isActive, updatedByName } });
      if (isActive) await this.deactivateOthers(tx, hotelId, roomType, id);
      return tx.roomCardTemplate.findUniqueOrThrow({ where: { id }, select: TEMPLATE_SELECT });
    });
  }

  async duplicate(actor: { userId: string }, id: string) {
    const source = await this.get(id);
    return this.prisma.roomCardTemplate.create({
      data: {
        name: `${source.name} (نسخة)`.slice(0, 80),
        hotelId: source.hotelId,
        roomType: source.roomType,
        isActive: false,
        ratio: source.ratio,
        background: source.background,
        backgroundImage: source.backgroundImage,
        elements: source.elements as Prisma.InputJsonValue,
        back: (source.back as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        updatedByName: await this.authorName(actor.userId),
      },
      select: TEMPLATE_SELECT,
    });
  }

  async remove(id: string) {
    await this.get(id);
    await this.prisma.roomCardTemplate.delete({ where: { id } });
    return { deleted: true };
  }

  /**
   * The cards of a booking's housed passengers: each with the design of its hotel (its own active one, else the
   * general one) and the values filled in. A hotel with neither shows no card.
   */
  async forBooking(booking: {
    status: string;
    bookingReference: string;
    trip: { id: string; departureTime: Date };
    passengers: {
      id: string;
      fullName: string;
      seatNumber: string | null;
      hotelRoomId?: string | null;
      roommates?: string[];
      hotelRoom: { number: string; type: string; hotelBooking: { checkIn: Date; checkOut: Date; mealPlan: string | null; hotel: { id?: string; name: string; city: string } } } | null;
    }[];
  }) {
    if (!ACTIVE_STATUSES.includes(booking.status)) return { templates: {}, cards: [] };
    const housed = booking.passengers.filter((p) => p.hotelRoom?.hotelBooking.hotel.id);
    if (housed.length === 0) return { templates: {}, cards: [] };
    const hotelIds = [...new Set(housed.map((p) => p.hotelRoom!.hotelBooking.hotel.id!))];
    const designs = await this.prisma.roomCardTemplate.findMany({
      where: { isActive: true, OR: [{ hotelId: null }, { hotelId: { in: hotelIds } }] },
      select: { ...PUBLIC_TEMPLATE_SELECT, hotelId: true, roomType: true },
    });
    // The most specific design: the hotel's for this room type, the hotel's for both, then the general ones the same way.
    const pick = (hotelId: string | null, roomType: string) =>
      designs.find((d) => d.hotelId === hotelId && d.roomType === roomType) ?? designs.find((d) => d.hotelId === hotelId && d.roomType === null);
    const designOf = (hotelId: string, roomType: string) => pick(hotelId, roomType) ?? pick(null, roomType) ?? null;
    if (!housed.some((p) => designOf(p.hotelRoom!.hotelBooking.hotel.id!, p.hotelRoom!.type))) return { templates: {}, cards: [] };

    // Everyone in each room, for the back of the card: names, and a phone to reach each one (the traveler's own, else
    // the number their booking was made with). Shared rooms only show this to whoever is in the same room.
    const roomIds = [...new Set(housed.map((p) => p.hotelRoomId).filter((id): id is string => !!id))];
    const occupants = roomIds.length
      ? await this.prisma.bookingPassenger.findMany({
          where: { hotelRoomId: { in: roomIds }, booking: { status: { in: ACTIVE_STATUSES as BookingStatus[] } } },
          orderBy: { fullName: 'asc' },
          select: { id: true, fullName: true, phone: true, seatNumber: true, hotelRoomId: true, booking: { select: { user: { select: { phone: true } } } } },
        })
      : [];
    // A phone or seat leaves the server only when the card's design has a guests list that shows it.
    const shown = (design: { elements: Prisma.JsonValue; back: Prisma.JsonValue }) => {
      const back = (design.back ?? defaultBack('#0F2A5C')) as { elements?: unknown };
      const lists = [...(Array.isArray(design.elements) ? design.elements : []), ...(Array.isArray(back.elements) ? back.elements : [])].filter(
        (el: any) => el?.type === 'guests' && !el.hidden,
      ) as { showPhone?: boolean; showSeat?: boolean }[];
      return { phone: lists.some((el) => el.showPhone !== false), seat: lists.some((el) => el.showSeat === true) };
    };
    const occupantsOf = (passengerId: string, roomId: string | null | undefined, show: { phone: boolean; seat: boolean }): RoomCardOccupant[] =>
      occupants
        .filter((o) => o.hotelRoomId === roomId)
        .map((o) => ({
          name: o.fullName,
          phone: show.phone ? o.phone || o.booking.user?.phone || null : null,
          seat: show.seat && o.seatNumber ? seatLabel(o.seatNumber) : null,
          isSelf: o.id === passengerId,
        }))
        .sort((a, b) => Number(b.isSelf) - Number(a.isSelf));

    // The trip's supervisor, the primary one first; the phone only once the trip's contact window has opened.
    const supervisors = await this.prisma.tripSupervisor.findMany({
      where: { tripId: booking.trip.id },
      orderBy: { isPrimary: 'desc' },
      select: { user: { select: { name: true, phone: true } } },
    });
    const supervisor = supervisors.find((row) => row.user.phone)?.user ?? supervisors[0]?.user ?? null;
    const opensBeforeHours = await this.appSettings.number('supervisorContactOpensBeforeHours');
    const showPhone = booking.trip.departureTime.getTime() - Date.now() <= opensBeforeHours * HOUR_MS;

    const templates: Record<string, { id: string; ratio: number; background: string; backgroundImage: string | null; elements: Prisma.JsonValue; back: Prisma.JsonValue }> = {};
    const cards = housed.flatMap((p) => {
      const room = p.hotelRoom!;
      const stay = room.hotelBooking;
      const design = designOf(stay.hotel.id!, room.type);
      if (!design) return [];
      const { hotelId: _hotel, roomType: _type, ...publicDesign } = design;
      // Every card can turn over: a design without its own back gets the default one.
      templates[design.id] = { ...publicDesign, back: publicDesign.back ?? (defaultBack(publicDesign.background) as Prisma.JsonValue) };
      const values: Record<RoomCardVariable, string> = {
        passengerName: p.fullName,
        roomNumber: room.number,
        hotelName: stay.hotel.name,
        hotelCity: stay.hotel.city,
        roomType: room.type === 'PRIVATE' ? 'غرفة خاصة' : 'غرفة مشتركة',
        checkIn: formatDay(stay.checkIn),
        checkOut: formatDay(stay.checkOut),
        nights: String(Math.max(0, Math.round((stay.checkOut.getTime() - stay.checkIn.getTime()) / DAY_MS))),
        mealPlan: stay.mealPlan ?? '',
        bookingReference: booking.bookingReference,
        seatNumber: p.seatNumber ? seatLabel(p.seatNumber) : '',
        supervisorName: supervisor?.name ?? '',
        supervisorPhone: showPhone ? supervisor?.phone ?? '' : '',
        roommates: (p.roommates ?? []).join('، '),
      };
      return [{ passengerId: p.id, templateId: design.id, roomType: room.type, values, occupants: occupantsOf(p.id, p.hotelRoomId, shown(design)) }];
    });
    return { templates, cards };
  }

  /**
   * The card of a hotel-only stay (سكن فقط): always a private room, so the hotel's private design, else its design for
   * both, else the general ones the same way. A stay has no room number or trip, so those values are empty; its guests
   * fill the guests list. Null when no design is active.
   */
  async forStay(stay: {
    reference: string;
    customerName: string | null;
    customerPhone: string;
    hotel: { id: string; name: string; city: string };
    checkIn: Date;
    checkOut: Date;
    nights: number;
    guests: { fullName: string; phone?: string | null }[];
  }) {
    const designs = await this.prisma.roomCardTemplate.findMany({
      where: { isActive: true, OR: [{ hotelId: null }, { hotelId: stay.hotel.id }] },
      select: { ...PUBLIC_TEMPLATE_SELECT, hotelId: true, roomType: true },
    });
    const pick = (hotelId: string | null) => designs.find((d) => d.hotelId === hotelId && d.roomType === 'PRIVATE') ?? designs.find((d) => d.hotelId === hotelId && d.roomType === null);
    const design = pick(stay.hotel.id) ?? pick(null);
    if (!design) return null;
    const { hotelId: _hotel, roomType: _type, ...publicDesign } = design;
    const names = stay.guests.map((guest) => guest.fullName).filter(Boolean);
    const first = names[0] ?? stay.customerName ?? '';
    const values: Record<RoomCardVariable, string> = {
      passengerName: first,
      roomNumber: '',
      hotelName: stay.hotel.name,
      hotelCity: stay.hotel.city,
      roomType: 'غرفة خاصة',
      checkIn: formatDay(stay.checkIn),
      checkOut: formatDay(stay.checkOut),
      nights: String(stay.nights),
      mealPlan: '',
      bookingReference: stay.reference,
      seatNumber: '',
      supervisorName: '',
      supervisorPhone: '',
      roommates: names.slice(1).join('، '),
    };
    const occupants: RoomCardOccupant[] = (stay.guests.length ? stay.guests : [{ fullName: first, phone: stay.customerPhone }]).map((guest, index) => ({
      name: guest.fullName,
      phone: guest.phone || (index === 0 ? stay.customerPhone : null),
      seat: null,
      isSelf: index === 0,
    }));
    return {
      design: { ...publicDesign, back: publicDesign.back ?? (defaultBack(publicDesign.background) as Prisma.JsonValue) },
      values,
      occupants,
    };
  }
}

@ApiTags('Room cards')
@Controller('room-cards')
@ApiBearerAuth()
class RoomCardsController {
  constructor(private cards: RoomCardsService) {}

  @Get('variables')
  @RequirePermission('hotels.view')
  @ApiOperation({ summary: 'What a room card can show, with an example of each' })
  variables() {
    return this.cards.variables();
  }

  @Get()
  @RequirePermission('hotels.view')
  @ApiOperation({ summary: 'Every room card design, the general ones first' })
  list() {
    return this.cards.list();
  }

  @Get(':id')
  @RequirePermission('hotels.view')
  get(@Param('id') id: string) {
    return this.cards.get(id);
  }

  @Post()
  @RequirePermission('hotels.manage')
  @ApiOperation({ summary: 'Add a room card design, general or for one hotel' })
  create(@Req() req, @Body() dto: CreateRoomCardDto) {
    return this.cards.create(req.user, dto);
  }

  @Patch(':id')
  @RequirePermission('hotels.manage')
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateRoomCardDto) {
    return this.cards.update(req.user, id, dto);
  }

  @Post(':id/duplicate')
  @RequirePermission('hotels.manage')
  duplicate(@Req() req, @Param('id') id: string) {
    return this.cards.duplicate(req.user, id);
  }

  @Delete(':id')
  @RequirePermission('hotels.manage')
  remove(@Param('id') id: string) {
    return this.cards.remove(id);
  }
}

@Module({
  controllers: [RoomCardsController],
  providers: [RoomCardsService],
  exports: [RoomCardsService],
})
export class RoomCardsModule {}
