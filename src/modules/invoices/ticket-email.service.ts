import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as QRCode from 'qrcode';
import { MailAttachment, MailService } from '../../common/services/mail.service';
import { PrismaService } from '../../common/services/prisma.service';
import { serviceHasStay } from '../../common/utils/booking-kinds.util';
import { ridesBack } from '../../common/utils/linked-seats.util';
import { compareSeats, seatLabel } from '../../common/utils/seat-label.util';
import { formatRiyadhDate, formatRiyadhTime } from '../../common/utils/time.util';
import { CashActor } from '../cash/cash.service';
import { ensureTrackingToken, mapLinkOf, publicWebUrl, trackingUrl } from '../trip-followup/followup.util';
import { InvoicesService } from './invoices.service';

/** The client's email design (تذكرة دروب الهجرة الالكترونية ايميل.pdf), in colours every mail app draws. */
const C = {
  night: '#0B1A3A',
  card: '#12295C',
  gold: '#C4974A',
  goldSoft: '#F1E6D2',
  cream: '#F6F3EE',
  page: '#ECEAE4',
  line: '#E6DFD2',
  ink: '#0B1A3A',
  soft: '#6B7280',
  red: '#A3433A',
  green: '#1E7A4C',
  amber: '#B26B12',
};
const FONT = "Tahoma, 'Segoe UI', Arial, sans-serif";
const ASSETS = join(__dirname, '..', '..', '..', 'assets', 'email');
const ROOM_LABELS: Record<string, string> = { SHARED: 'غرفة مشتركة', PRIVATE: 'غرفة خاصة' };
const LEG_LABELS = { OUTBOUND: 'ذهاب', RETURN: 'عودة', ONE: 'الرحلة' } as const;

const esc = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const money = (value: number) => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const travellersLabel = (count: number) => (count === 1 ? 'راكب واحد' : count === 2 ? 'راكبان' : count <= 10 ? `${count} ركاب` : `${count} راكبًا`);
const companionsLabel = (count: number) => (count === 1 ? 'ومعه راكب واحد' : count === 2 ? 'ومعه راكبان' : count <= 10 ? `ومعه ${count} ركاب` : `ومعه ${count} راكبًا`);
const nightsLabel = (count: number) => (count === 1 ? 'ليلة واحدة' : count === 2 ? 'ليلتان' : count <= 10 ? `${count} ليالٍ` : `${count} ليلة`);
const durationLabel = (from: Date, to: Date | null) => {
  if (!to || to <= from) return null;
  const minutes = Math.round((to.getTime() - from.getTime()) / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} س ${minutes % 60 ? `${minutes % 60} د` : ''}`.trim() : `${minutes} د`;
};
const dayMonth = (date: Date) => new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Riyadh' }).format(date);
const weekday = (date: Date) => new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { weekday: 'long', timeZone: 'Asia/Riyadh' }).format(date);
const stayDay = (date: Date) => new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(date);

type Stub = { name: string; ticketNumber: string; seat: string; qrCid: string | null; main: boolean };
type Leg = {
  label: string;
  tripCode: string;
  from: string;
  to: string;
  departure: Date;
  arrival: Date | null;
  gatherTime: string | null;
  opensAt: Date;
  bus: string;
  seats: string[];
  pointName: string | null;
  pointLink: string | null;
  stubs: Stub[];
};

const TRIP_SELECT = {
  tripCode: true,
  origin: true,
  destination: true,
  departureTime: true,
  estimatedArrivalAt: true,
  busType: true,
  boardingOpensBeforeMinutes: true,
  bus: { select: { plateNumber: true, seatCount: true } },
} as const;

/** The booking confirmation and e-tickets sent to the customer's email from the panel (client request 2026-12-10). */
@Injectable()
export class TicketEmailService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private mail: MailService,
    private invoices: InvoicesService,
  ) {}

  /** What the send box needs: whether email works, and the customer's own address when their profile has one. */
  async prepare(actor: CashActor, bookingId: string) {
    await this.invoices.printable(actor, bookingId);
    const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { user: { select: { email: true } } } });
    return { configured: await this.mail.isConfigured(), sender: await this.mail.sender(), email: booking.user.email ?? '' };
  }

  async send(actor: CashActor, bookingId: string, to: string) {
    // Throws for a booking this employee cannot see, like the printed invoice.
    const invoice = await this.invoices.printable(actor, bookingId);
    if (invoice.isCancelled) throw new BadRequestException('الحجز ملغى، فلا تُرسل تذاكره');
    // One invoice for the whole booking is one amount: paid and owed of the way there and back together, never a leg's half.
    const email = await this.build(invoice.journey ? { ...invoice, paid: invoice.journey.paid, remaining: invoice.journey.remaining } : invoice);
    await this.mail.send({ to: to.trim(), ...email });
    return { ok: true, to: to.trim() };
  }

  private async build(invoice: Awaited<ReturnType<InvoicesService['printable']>>) {
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: invoice.journeyBookingIds }, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        bookingReference: true,
        groupReference: true,
        kind: true,
        leg: true,
        serviceType: true,
        roomChoice: true,
        stayNights: true,
        stayCheckIn: true,
        stayCheckOut: true,
        stayHotel: { select: { name: true, city: true } },
        boardingCity: true,
        dropOffCity: true,
        boardingPointId: true,
        boardingPointName: true,
        boardingPointTime: true,
        user: { select: { name: true } },
        trip: { select: { ...TRIP_SELECT, direction: true, reverseDepartureAt: true, reverseTrip: { select: TRIP_SELECT } } },
        passengers: {
          where: { cancelled: false },
          orderBy: { position: 'asc' },
          select: { fullName: true, seatNumber: true, nationality: true, hotelRoom: { select: { type: true } }, ticket: { select: { id: true, ticketNumber: true, signedToken: true, status: true } } },
        },
      },
    });
    bookings.sort((a, b) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime());
    if (!bookings.length) throw new BadRequestException('لا توجد تذاكر سارية في هذا الحجز');
    const first = bookings[0];

    // One QR per ticket, attached inline: mail apps block pictures written into the page itself.
    const attachments: MailAttachment[] = [
      { filename: 'logo.png', content: readFileSync(join(ASSETS, 'logo-white.png')), contentType: 'image/png', cid: 'durob-logo' },
      { filename: 'bus.jpg', content: readFileSync(join(ASSETS, 'bus.jpg')), contentType: 'image/jpeg', cid: 'durob-bus' },
    ];
    const qrCids = new Map<string, string>();
    const qrOf = async (ticket: { id: string; signedToken: string; status: string } | null) => {
      if (!ticket || ticket.status === 'CANCELLED') return null;
      if (!qrCids.has(ticket.id)) {
        const cid = `qr-${ticket.id}`;
        const content = await QRCode.toBuffer(ticket.signedToken, { margin: 1, width: 260, errorCorrectionLevel: 'M', color: { dark: C.night, light: '#FFFFFF' } });
        attachments.push({ filename: `qr-${ticket.id}.png`, content, contentType: 'image/png', cid });
        qrCids.set(ticket.id, cid);
      }
      return qrCids.get(ticket.id)!;
    };

    const points = await this.prisma.boardingPoint.findMany({
      where: { id: { in: bookings.map((b) => b.boardingPointId).filter((id): id is string => !!id) } },
      select: { id: true, name: true, address: true, lat: true, lng: true },
    });

    const legs: Leg[] = [];
    for (const booking of bookings) {
      const passengers = [...booking.passengers].sort((a, b) => compareSeats(a.seatNumber, b.seatNumber));
      const stubs: Stub[] = [];
      for (const [index, p] of booking.passengers.entries()) {
        if (!p.ticket) continue;
        stubs.push({ name: p.fullName, ticketNumber: p.ticket.ticketNumber, seat: seatLabel(p.seatNumber), qrCid: await qrOf(p.ticket), main: index === 0 });
      }
      const point = points.find((row) => row.id === booking.boardingPointId);
      const { trip } = booking;
      const label = booking.leg === 'RETURN' ? LEG_LABELS.RETURN : bookings.length > 1 || (trip.direction === 'ROUND_TRIP' && ridesBack(booking.kind)) ? LEG_LABELS.OUTBOUND : LEG_LABELS.ONE;
      legs.push({
        label,
        tripCode: trip.tripCode,
        from: booking.boardingCity ?? trip.origin,
        to: booking.dropOffCity ?? trip.destination,
        departure: trip.departureTime,
        arrival: trip.estimatedArrivalAt,
        gatherTime: booking.boardingPointTime,
        opensAt: new Date(trip.departureTime.getTime() - trip.boardingOpensBeforeMinutes * 60_000),
        bus: [trip.busType, trip.bus ? `${trip.bus.seatCount} مقعدًا` : null].filter(Boolean).join(' · '),
        seats: passengers.map((p) => seatLabel(p.seatNumber)),
        pointName: booking.boardingPointName ?? point?.name ?? null,
        pointLink: mapLinkOf(point),
        stubs,
      });
      // A round trip on one record rides back on the trip's reverse with the same tickets and seats.
      if (bookings.length === 1 && trip.direction === 'ROUND_TRIP' && ridesBack(booking.kind)) {
        const back = trip.reverseTrip;
        const departure = back?.departureTime ?? trip.reverseDepartureAt;
        if (departure) {
          legs.push({
            label: LEG_LABELS.RETURN,
            tripCode: back?.tripCode ?? trip.tripCode,
            from: back?.origin ?? booking.dropOffCity ?? trip.destination,
            to: back?.destination ?? booking.boardingCity ?? trip.origin,
            departure,
            arrival: back?.estimatedArrivalAt ?? null,
            gatherTime: null,
            opensAt: new Date(departure.getTime() - (back?.boardingOpensBeforeMinutes ?? trip.boardingOpensBeforeMinutes) * 60_000),
            bus: [back?.busType ?? trip.busType, (back?.bus ?? trip.bus) ? `${(back?.bus ?? trip.bus)!.seatCount} مقعدًا` : null].filter(Boolean).join(' · '),
            seats: passengers.map((p) => seatLabel(p.seatNumber)),
            pointName: null,
            pointLink: null,
            stubs,
          });
        }
      }
    }

    const stayBooking = bookings.find((b) => b.stayHotel || serviceHasStay(b.serviceType));
    const stay = stayBooking?.stayHotel
      ? {
          hotel: stayBooking.stayHotel.name,
          detail: [stayBooking.stayHotel.city, ROOM_LABELS[stayBooking.passengers.find((p) => p.hotelRoom)?.hotelRoom?.type ?? stayBooking.roomChoice ?? ''] ?? null].filter(Boolean).join(' · '),
          checkIn: stayBooking.stayCheckIn,
          checkOut: stayBooking.stayCheckOut,
          nights: stayBooking.stayNights,
        }
      : null;

    const reference = first.groupReference ?? first.bookingReference;
    const owner = first.passengers[0]?.fullName ?? first.user.name ?? invoice.passengerName ?? '';
    const firstName = owner.split(/\s+/)[0] ?? '';
    const travellers = first.passengers.length;
    const outbound = legs[0];
    const roundTrip = legs.length > 1;
    const routeText = `${outbound.from} ${roundTrip ? '⇄' : '←'} ${outbound.to}`;
    const token = await ensureTrackingToken(this.prisma, first.id);
    const trackLink = token ? trackingUrl(publicWebUrl(this.config.get<string>('PUBLIC_WEB_URL'), this.config.get<string>('CORS_ORIGINS')), token) : null;
    const phone = invoice.contacts.map((line) => line.replace(/[^\d+]/g, '')).find((digits) => digits.replace(/\D/g, '').length >= 8) ?? null;

    const html = render({ invoice, legs, stay, reference, owner, firstName, travellers, routeText, trackLink, phone, passengers: bookings });
    const text = [
      `تم تأكيد حجزك ${reference}`,
      `${routeText} · ${formatRiyadhDate(outbound.departure)}`,
      ...legs.map((leg) => `${leg.label} ${leg.tripCode}: ${leg.from} ← ${leg.to} · ${dayMonth(leg.departure)} ${formatRiyadhTime(leg.departure)} · المقاعد ${leg.seats.join('، ')}`),
      ...(stay ? [`السكن: ${stay.hotel}${stay.nights ? ` · ${nightsLabel(stay.nights)}` : ''}`] : []),
      `الإجمالي: ${money(invoice.total)} ر.س · المدفوع ${money(invoice.paid)} · المتبقي ${money(invoice.remaining)}`,
      ...(trackLink ? [`تتبّع الحافلة: ${trackLink}`] : []),
      invoice.seller.name,
    ].join('\n');

    return { subject: `تم تأكيد حجزك ${reference} — ${routeText}`, html, text, attachments };
  }
}

type RenderInput = {
  invoice: Awaited<ReturnType<InvoicesService['printable']>>;
  legs: Leg[];
  stay: { hotel: string; detail: string; checkIn: Date | null; checkOut: Date | null; nights: number | null } | null;
  reference: string;
  owner: string;
  firstName: string;
  travellers: number;
  routeText: string;
  trackLink: string | null;
  phone: string | null;
  passengers: { leg: string | null; passengers: { fullName: string; seatNumber: string | null; nationality: string | null }[] }[];
};

const label = (text: string, color = C.soft) => `<div style="font-size:11px;color:${color};line-height:18px">${esc(text)}</div>`;

function stateBadge(invoice: RenderInput['invoice']) {
  const [text, color] =
    invoice.remaining <= 0 ? ['حجز مؤكد ومدفوع', C.green] : invoice.paid > 0 ? [`حجز مؤكد · المتبقي ${money(invoice.remaining)} ر.س`, C.amber] : [`حجز مؤكد · المستحق ${money(invoice.remaining)} ر.س`, C.amber];
  return `<span style="display:inline-block;background:${color};color:#fff;font-weight:bold;font-size:13px;border-radius:999px;padding:8px 20px">✓ ${esc(text)}</span>`;
}

function legCard(leg: Leg) {
  const duration = durationLabel(leg.departure, leg.arrival);
  const cell = (title: string, value: string, note: string, valueColor = C.ink) =>
    `<td width="25%" valign="top" style="padding:14px 6px 4px">${label(title)}<div style="font-size:14px;font-weight:bold;color:${valueColor};line-height:22px">${esc(value)}</div>${label(note)}</td>`;
  const stubs = leg.stubs
    .map(
      (stub, index) => `
      <tr><td style="padding:0 24px"><div style="border-top:2px dashed ${C.line};height:1px;line-height:1px">&nbsp;</div></td></tr>
      <tr><td style="padding:16px 24px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="top">
            ${label(stub.main ? 'الراكب الرئيسي' : `مرافق ${index}`)}
            <div style="font-size:16px;font-weight:bold;color:${C.ink};line-height:26px">${esc(stub.name)}</div>
            ${stub.main && leg.stubs.length > 1 ? label(`${companionsLabel(leg.stubs.length - 1)}`) : ''}
            <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:10px"><tr>
              <td style="padding-left:24px">${label('رقم التذكرة')}<div dir="ltr" style="font-size:13px;font-weight:bold;color:${C.card};text-align:right">${esc(stub.ticketNumber)}</div></td>
              <td>${label('المقعد')}<div style="font-size:13px;font-weight:bold;color:${C.card}">${esc(stub.seat)}</div></td>
            </tr></table>
          </td>
          <td width="124" valign="top" align="center">
            ${stub.qrCid ? `<img src="cid:${stub.qrCid}" width="112" height="112" alt="رمز الصعود" style="display:block;border:1px solid ${C.line};border-radius:10px;padding:6px;background:#fff">${label('امسح عند الصعود', '#7A5A22')}` : ''}
          </td>
        </tr></table>
      </td></tr>`,
    )
    .join('');
  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:18px;overflow:hidden;margin-bottom:22px;border:1px solid ${C.line}">
    <tr><td style="background:${C.card};padding:18px 24px 20px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td><span style="display:inline-block;background:${C.gold};color:${C.night};font-weight:bold;font-size:12px;border-radius:999px;padding:4px 14px">${esc(leg.label)}</span> <b style="color:#fff;font-size:14px">&nbsp;بطاقة صعود</b></td>
        <td align="left" style="color:#AFC0E0;font-size:12px">رحلة <b dir="ltr" style="color:#fff">${esc(leg.tripCode)}</b></td>
      </tr></table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px"><tr>
        <td width="38%" valign="top">
          <div style="font-size:26px;font-weight:bold;color:#fff;line-height:34px">${esc(leg.from)}</div>
          <div style="font-size:24px;font-weight:bold;color:${C.gold};margin-top:8px" dir="ltr">${esc(formatRiyadhTime(leg.departure))}</div>
          ${label('المغادرة', '#AFC0E0')}
        </td>
        <td width="24%" align="center" valign="middle">
          <div style="color:${C.gold};font-size:18px;letter-spacing:2px">&larr; • • •</div>
          ${duration ? `<div style="color:#fff;font-size:12px;margin-top:4px">${esc(duration)}</div>` : ''}
        </td>
        <td width="38%" valign="top" align="left">
          <div style="font-size:26px;font-weight:bold;color:#fff;line-height:34px;text-align:left">${esc(leg.to)}</div>
          <div style="font-size:24px;font-weight:bold;color:${C.gold};margin-top:8px;text-align:left" dir="ltr">${leg.arrival ? esc(formatRiyadhTime(leg.arrival)) : '—'}</div>
          <div style="font-size:11px;color:#AFC0E0;text-align:left">الوصول المتوقع</div>
        </td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:4px 18px 0">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        ${cell('التاريخ', dayMonth(leg.departure), weekday(leg.departure))}
        ${leg.gatherTime ? cell('موعد التجمع', leg.gatherTime, 'في نقطة التجمع', C.red) : cell('يُفتح الصعود', formatRiyadhTime(leg.opensAt), 'قبل المغادرة', C.red)}
        ${cell('الحافلة', leg.bus || '—', '')}
        ${cell(leg.seats.length > 1 ? 'المقاعد' : 'المقعد', leg.seats.join('، '), '')}
      </tr></table>
    </td></tr>
    ${
      leg.pointName
        ? `<tr><td style="padding:12px 24px 18px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.cream};border-radius:12px"><tr>
        <td style="padding:12px 16px">${label('نقطة التجمع والصعود')}<div style="font-size:14px;font-weight:bold;color:${C.ink}">📍 ${esc(leg.pointName)}</div></td>
        ${leg.pointLink ? `<td width="110" align="left" style="padding:12px 16px"><a href="${esc(leg.pointLink)}" style="display:inline-block;background:${C.card};color:#fff;text-decoration:none;font-weight:bold;font-size:12px;border-radius:999px;padding:8px 18px">الخريطة</a></td>` : ''}
      </tr></table>
    </td></tr>`
        : '<tr><td style="height:12px"></td></tr>'
    }
    ${stubs}
  </table>`;
}

/** Exported for previewing the design with sample data. */
export function render(input: RenderInput) {
  const { invoice, legs, stay } = input;
  const outbound = legs[0];
  const section = (title: string) => `<div style="font-size:18px;font-weight:bold;color:${C.ink};margin:6px 0 14px">${esc(title)}</div>`;
  const whiteCard = (body: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:18px;border:1px solid ${C.line};margin-bottom:22px"><tr><td style="padding:18px 24px">${body}</td></tr></table>`;

  const legOf = (leg: string | null) => (leg === 'RETURN' ? 'عودة' : 'ذهاب');
  const travellerRows = input.passengers[0].passengers
    .map((p, index) => {
      const seatsByLeg = input.passengers.map((b) => ({ leg: legOf(b.leg), seat: seatLabel(b.passengers.find((q) => q.fullName === p.fullName)?.seatNumber) }));
      const columns = (seatsByLeg.length > 1 ? seatsByLeg : legs.length > 1 ? legs.map((leg) => ({ leg: leg.label, seat: seatLabel(p.seatNumber) })) : [{ leg: 'المقعد', seat: seatLabel(p.seatNumber) }])
        .map((col) => `<td width="64" align="center" valign="middle">${label(col.leg)}<div style="font-size:15px;font-weight:bold;color:${C.card}">${esc(col.seat)}</div></td>`)
        .join('');
      return `<tr>
        <td width="44" valign="middle" style="padding:12px 0;${index ? `border-top:1px solid ${C.line}` : ''}"><div style="width:36px;height:36px;line-height:36px;border-radius:18px;background:${C.card};color:${C.gold};text-align:center;font-weight:bold">${esc(p.fullName.trim().charAt(0))}</div></td>
        <td valign="middle" style="padding:12px 8px;${index ? `border-top:1px solid ${C.line}` : ''}"><div style="font-size:14px;font-weight:bold;color:${C.ink}">${esc(p.fullName)}</div>${p.nationality ? label(p.nationality) : ''}</td>
        ${columns.replace(/<td /g, `<td style="${index ? `border-top:1px solid ${C.line}` : ''}" `)}
      </tr>`;
    })
    .join('');

  const payRow = (name: string, value: string, color = C.ink) =>
    `<tr><td style="padding:7px 0;font-size:13px;color:${C.soft}">${esc(name)}</td><td align="left" style="padding:7px 0;font-size:14px;color:${color}" dir="ltr">${value} <span style="font-size:10px;color:${C.soft}">ر.س</span></td></tr>`;
  const vatPercent = Math.round(invoice.vatRate * (invoice.vatRate <= 1 ? 100 : 1));

  const tips = [
    ['⏰', 'احضر مبكرًا', 'كن في نقطة التجمع قبل موعدها؛ الحافلة تغادر في موعدها.'],
    ['🪪', 'الهوية لكل راكب', 'أحضر الهوية الوطنية أو الإقامة، وأظهر رمز QR من جوالك أو مطبوعًا.'],
    ['🧳', 'الأمتعة', 'ضع اسمك ورقم حجزك على كل حقيبة قبل تسليمها لمشرف الرحلة.'],
    ['🧭', 'تتبّع الحافلة', 'يوم الرحلة تابع موقع الحافلة مباشرة من رابط التتبع.'],
  ]
    .map(
      ([icon, title, body]) => `<tr>
      <td width="44" valign="top" style="padding:8px 0"><div style="width:36px;height:36px;line-height:36px;border-radius:10px;background:${C.goldSoft};text-align:center;font-size:17px">${icon}</div></td>
      <td valign="top" style="padding:8px 10px"><div style="font-size:14px;font-weight:bold;color:${C.ink}">${esc(title)}</div><div style="font-size:12px;color:${C.soft};line-height:20px">${esc(body)}</div></td>
    </tr>`,
    )
    .join('');

  const seller = invoice.seller;
  const footerLines = [
    seller.name,
    [seller.crNumber ? `سجل تجاري ${seller.crNumber}` : null, seller.vatNumber ? `الرقم الضريبي ${seller.vatNumber}` : null, seller.city].filter(Boolean).join(' · '),
  ].filter(Boolean);
  const waDigits = input.phone?.replace(/\D/g, '').replace(/^0/, '966') ?? null;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(`تأكيد الحجز ${input.reference}`)}</title></head>
<body style="margin:0;padding:0;background:${C.page}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" dir="rtl" style="width:100%;max-width:600px;font-family:${FONT};direction:rtl;text-align:right;color:${C.ink}">

  <tr><td style="background:${C.night};border-radius:20px 20px 0 0;padding:22px 28px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td><div style="font-size:12px;color:${C.gold}">تأكيد الحجز</div><div style="font-size:15px;color:#E5EAF5;margin-top:2px">التذكرة الإلكترونية وبطاقات الصعود</div></td>
      <td align="left"><img src="cid:durob-logo" width="150" alt="دروب الهجرة" style="display:block;border:0"></td>
    </tr></table>
  </td></tr>
  <tr><td style="background:${C.night};line-height:0"><img src="cid:durob-bus" width="600" alt="" style="display:block;width:100%;height:auto;border:0"></td></tr>
  <tr><td align="center" style="background:${C.night};padding:4px 28px 0">${stateBadge(invoice)}</td></tr>
  <tr><td align="center" style="background:${C.night};padding:20px 36px 8px">
    <div style="font-size:26px;font-weight:bold;color:#fff">رحلتك جاهزة يا ${esc(input.firstName)}</div>
    <div style="font-size:14px;color:#C9D2E6;line-height:24px;margin-top:8px">احتفظ بهذه الرسالة، وأظهر رمز QR لمشرف الرحلة عند الصعود. نتمنى لك رحلة آمنة ومريحة.</div>
  </td></tr>
  <tr><td style="background:${C.night};padding:16px 28px 22px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #2A3B63;border-bottom:1px solid #2A3B63"><tr>
      <td width="33%" align="center" style="padding:16px 6px;border-left:1px solid #2A3B63">${label('رقم الحجز', '#AFC0E0')}<div dir="ltr" style="font-size:24px;font-weight:bold;color:${C.gold};letter-spacing:2px">${esc(input.reference)}</div></td>
      <td width="34%" align="center" style="padding:16px 6px;border-left:1px solid #2A3B63">${label(invoice.bookingType, '#AFC0E0')}<div style="font-size:15px;font-weight:bold;color:#fff">${esc(input.routeText)}</div><div style="font-size:11px;color:#C9D2E6">${esc(`${weekday(outbound.departure)} ${dayMonth(outbound.departure)}`)}</div></td>
      <td width="33%" align="center" style="padding:16px 6px">${label('الركاب', '#AFC0E0')}<div style="font-size:15px;font-weight:bold;color:#fff">${esc(travellersLabel(input.travellers))}</div></td>
    </tr></table>
  </td></tr>
  <tr><td style="background:${C.gold};height:6px;line-height:6px;font-size:0">&nbsp;</td></tr>

  <tr><td style="background:${C.cream};padding:26px 26px 6px">
    ${section('بطاقات الصعود')}
    ${legs.map(legCard).join('')}

    ${
      stay
        ? whiteCard(`
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td width="48" valign="top"><div style="width:40px;height:40px;line-height:40px;border-radius:10px;background:${C.goldSoft};text-align:center;font-size:18px">🏨</div></td>
        <td valign="top">${label('السكن')}<div style="font-size:17px;font-weight:bold;color:${C.ink}">${esc(stay.hotel)}</div>${stay.detail ? label(stay.detail) : ''}</td>
      </tr></table>
      <div style="border-top:1px solid ${C.line};margin:14px 0 10px"></div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td>${label('تسجيل الدخول')}<div style="font-size:14px;font-weight:bold">${stay.checkIn ? esc(stayDay(stay.checkIn)) : '—'}</div></td>
        <td>${label('تسجيل الخروج')}<div style="font-size:14px;font-weight:bold">${stay.checkOut ? esc(stayDay(stay.checkOut)) : '—'}</div></td>
        <td align="left">${label('الليالي')}<div style="font-size:14px;font-weight:bold">${stay.nights ?? '—'}</div></td>
      </tr></table>`)
        : ''
    }

    ${section('الركاب')}
    ${whiteCard(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${travellerRows}</table>`)}

    ${section('ملخص الدفع')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:18px;border:1px solid ${C.line};margin-bottom:22px;overflow:hidden">
      <tr><td style="padding:12px 24px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          ${invoice.discount > 0 ? payRow('المجموع', money(invoice.subtotal)) + payRow('الخصم', `-${money(invoice.discount)}`, C.green) : ''}
          ${payRow('المبلغ قبل الضريبة', money(invoice.taxable))}
          ${payRow(`ضريبة القيمة المضافة ${vatPercent}%`, money(invoice.vat))}
          ${invoice.remaining > 0 ? payRow('المدفوع', money(invoice.paid)) + payRow('المتبقي', money(invoice.remaining), C.red) : ''}
        </table>
      </td></tr>
      <tr><td style="background:${C.card};padding:16px 24px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
          <td><div style="font-size:16px;font-weight:bold;color:#fff">الإجمالي</div><div style="font-size:11px;color:#AFC0E0">شامل ضريبة القيمة المضافة${invoice.paymentLabel ? ` · ${esc(invoice.paymentLabel)}` : ''} · فاتورة ${esc(invoice.number)}</div></td>
          <td align="left"><span dir="ltr" style="font-size:26px;font-weight:bold;color:${C.gold}">${money(invoice.total)}</span> <span style="font-size:11px;color:${C.gold}">ر.س</span></td>
        </tr></table>
      </td></tr>
    </table>

    ${
      input.trackLink
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:22px"><tr><td align="center">
      <a href="${esc(input.trackLink)}" style="display:block;background:${C.card};color:#fff;text-decoration:none;font-weight:bold;font-size:15px;border-radius:999px;padding:15px 10px;text-align:center">تتبّع الحافلة مباشرة</a>
    </td></tr></table>`
        : ''
    }

    ${whiteCard(`<div style="font-size:16px;font-weight:bold;color:${C.ink};margin-bottom:6px">قبل السفر</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${tips}</table>`)}

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EADCC0;border-radius:18px;margin-bottom:26px"><tr>
      <td style="padding:18px 24px"><div style="font-size:16px;font-weight:bold;color:${C.ink}">تحتاج مساعدة؟</div><div style="font-size:12px;color:#5B4A2C">${invoice.contacts.length ? esc(invoice.contacts.join(' · ')) : 'فريقنا معك قبل الرحلة وأثناءها.'}</div></td>
      ${
        input.phone
          ? `<td align="left" style="padding:18px 24px;white-space:nowrap">
        ${waDigits ? `<a href="https://wa.me/${esc(waDigits)}" style="display:inline-block;background:${C.card};color:#fff;text-decoration:none;font-weight:bold;font-size:13px;border-radius:999px;padding:9px 18px">واتساب</a>` : ''}
        <a href="tel:${esc(input.phone)}" dir="ltr" style="display:inline-block;background:#fff;color:${C.ink};text-decoration:none;font-weight:bold;font-size:13px;border-radius:999px;padding:9px 18px">${esc(input.phone)}</a>
      </td>`
          : ''
      }
    </tr></table>
  </td></tr>

  <tr><td align="center" style="background:${C.night};border-radius:0 0 20px 20px;padding:26px 28px">
    <img src="cid:durob-logo" width="150" alt="دروب الهجرة" style="display:block;border:0;margin:0 auto">
    ${seller.tagline ? `<div style="font-size:14px;color:${C.gold};margin-top:10px">${esc(seller.tagline)}</div>` : ''}
    <div style="border-top:1px solid #2A3B63;margin:16px 0"></div>
    ${footerLines.map((line) => `<div style="font-size:11px;color:#AFC0E0;line-height:20px">${esc(line)}</div>`).join('')}
    ${invoice.footer ? `<div style="font-size:11px;color:#AFC0E0;line-height:20px">${esc(invoice.footer)}</div>` : ''}
  </td></tr>

</table>
</td></tr></table>
</body></html>`;
}
