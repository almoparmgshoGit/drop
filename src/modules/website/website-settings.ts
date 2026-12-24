import { applyDecorators } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { ThemeColor, WEBSITE_FONTS } from './website-theme';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, Length, Matches, MaxLength, ValidateIf, ValidateNested } from 'class-validator';

/**
 * إعدادات الموقع: everything the panel switches or rewrites on the customer website (durob-web), kept as one JSON document
 * in the Setting row `website.settings`. An empty text means "the website's own wording", so a reset is an empty field.
 * The website carries the same defaults (durob-web/lib/siteConfig.tsx) for when the server cannot be reached.
 */
export const WEBSITE_SETTINGS_KEY = 'website.settings';

/** The pages the panel can close. Programs, terms and privacy are always open: the booking and the law need them. */
export const WEBSITE_PAGES = ['programs', 'packages', 'builder', 'hotels', 'landmarks', 'track', 'services', 'about', 'faq', 'contact', 'waitlist', 'chat', 'complaints', 'invite'] as const;
export type WebsitePage = (typeof WEBSITE_PAGES)[number];
const ALWAYS_OPEN: WebsitePage[] = ['programs'];

export const WEBSITE_HOME_SECTIONS = ['welcome', 'banners', 'ways', 'news', 'packages', 'week', 'programs', 'steps', 'fleet', 'loyalty', 'track', 'branches'] as const;
export const WEBSITE_SOCIALS = ['x', 'instagram', 'tiktok', 'snapchat', 'facebook', 'youtube'] as const;

const Text = (max: number) => applyDecorators(Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)), IsString(), MaxLength(max, { message: `النص أطول من المسموح (${max} حرف)` }));
const Name = (max: number, message: string) => applyDecorators(Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)), IsString(), Length(1, max, { message }));
/** A page of the site (/hotels), or a full address. Anything else (javascript:, data:) is refused. */
const LINK = /^(\/(?!\/)\S*|https?:\/\/\S+|tel:\+?\d+|mailto:\S+@\S+)$/i;
const Link = () => applyDecorators(Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)), IsString(), MaxLength(500), Matches(LINK, { message: 'الرابط يبدأ بـ / لصفحة في الموقع، أو https:// لموقع آخر' }));
const OptionalLink = (web = false) =>
  applyDecorators(
    Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)),
    ValidateIf((_, value) => value !== ''),
    IsString(),
    MaxLength(500),
    Matches(web ? /^https?:\/\/\S+$/i : LINK, { message: web ? 'اكتب الرابط كاملًا، ويبدأ بـ https://' : 'الرابط يبدأ بـ / لصفحة في الموقع، أو https:// لموقع آخر' }),
  );
const Phone = () =>
  applyDecorators(
    Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\s-]/g, '') : value)),
    ValidateIf((_, value) => value !== ''),
    Matches(/^\+?\d{7,15}$/, { message: 'اكتب الرقم بالأرقام فقط، مثل 05XXXXXXXX' }),
  );
/** An uploaded photo's path on the API, or a full address. */
const Photo = () => applyDecorators(ValidateIf((_, value) => value !== ''), IsString(), MaxLength(500), Matches(/^(\/(?!\/)\S*|https?:\/\/\S+)$/i, { message: 'رابط الصورة غير صالح' }));
const Moment = () => applyDecorators(ValidateIf((_, value) => value !== ''), IsString(), Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/, { message: 'التاريخ غير صالح' }));
const List = (type: () => new () => object, max: number) => applyDecorators(IsArray(), ArrayMaxSize(max, { message: `الحد الأقصى ${max} عنصرًا` }), ValidateNested({ each: true }), Type(type));

export class WebsiteStatusDto {
  @IsBoolean() enabled: boolean;
  @Text(120) title: string;
  @Text(1000) message: string;
  /** Phone and WhatsApp on the closed page. */
  @IsBoolean() showContacts: boolean;
}
export class WebsiteBookingDto {
  @IsBoolean() enabled: boolean;
  @Text(600) message: string;
}
export class WebsiteBarDto {
  @IsBoolean() enabled: boolean;
  @Text(250) text: string;
  @Text(60) linkLabel: string;
  @OptionalLink() linkHref: string;
  @IsIn(['navy', 'gold', 'red']) tone: 'navy' | 'gold' | 'red';
  @Moment() startsAt: string;
  @Moment() endsAt: string;
}
export class WebsitePageDto {
  @IsBoolean() enabled: boolean;
  @Text(150) title: string;
  @Text(500) lead: string;
}
export class WebsiteMenuItemDto {
  @Link() href: string;
  @Name(60, 'اكتب اسم الرابط في القائمة') label: string;
  @IsBoolean() visible: boolean;
}
export class WebsiteHeroDto {
  @Text(80) line1: string;
  @Text(80) line2: string;
  @Text(400) lead: string;
  @IsBoolean() bookButton: boolean;
  @IsBoolean() whatsappButton: boolean;
  @IsBoolean() trackButton: boolean;
  @IsBoolean() departures: boolean;
  @IsBoolean() search: boolean;
  @IsBoolean() prayer: boolean;
}
export class WebsiteSectionDto {
  @IsIn(WEBSITE_HOME_SECTIONS) key: (typeof WEBSITE_HOME_SECTIONS)[number];
  @IsBoolean() visible: boolean;
  @Text(150) title: string;
  @Text(600) lead: string;
}
export class WebsiteStepDto {
  @Name(80, 'اكتب عنوان الخطوة') title: string;
  @Text(300) text: string;
}
export class WebsiteNewsItemDto {
  @Name(200, 'اكتب نص الخبر') text: string;
  @OptionalLink() href: string;
}
export class WebsiteNewsDto {
  /** The lines built from trips, packages and prices. */
  @IsBoolean() auto: boolean;
  @List(() => WebsiteNewsItemDto, 20) items: WebsiteNewsItemDto[];
}
export class WebsiteContactDto {
  /** Empty: the numbers of the general settings (رقم الدعم), shared with the app. */
  @Phone() phone: string;
  @Phone() whatsapp: string;
  @ValidateIf((_, value) => value !== '') @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @MaxLength(150) @Matches(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { message: 'البريد الإلكتروني غير صالح' }) email: string;
  @Text(300) whatsappMessage: string;
  @IsBoolean() whatsappButton: boolean;
  @IsBoolean() form: boolean;
  @OptionalLink(true) x: string;
  @OptionalLink(true) instagram: string;
  @OptionalLink(true) tiktok: string;
  @OptionalLink(true) snapchat: string;
  @OptionalLink(true) facebook: string;
  @OptionalLink(true) youtube: string;
}
export class WebsiteFooterLinkDto {
  @Name(60, 'اكتب اسم رابط أسفل الموقع') label: string;
  @Link() href: string;
}
export class WebsiteFooterColumnDto {
  @Name(60, 'اكتب عنوان عمود أسفل الموقع') title: string;
  @List(() => WebsiteFooterLinkDto, 15) links: WebsiteFooterLinkDto[];
}
export class WebsiteFooterDto {
  @Text(400) about: string;
  @Text(200) copyright: string;
  @IsBoolean() branches: boolean;
  @IsBoolean() apps: boolean;
  @OptionalLink(true) androidUrl: string;
  @OptionalLink(true) iosUrl: string;
  @List(() => WebsiteFooterColumnDto, 4) columns: WebsiteFooterColumnDto[];
}
export class WebsiteBrandDto {
  @Photo() logo: string;
  @Photo() logoWhite: string;
}
/** Empty = the website's own colour or font. */
export class WebsiteThemeDto {
  /** Buttons and highlights. */
  @ThemeColor() accent: string;
  @ThemeColor('#ffffff', 'اللون الأساسي فاتح، ولن يُقرأ النص الأبيض فوقه. اختر درجة أغمق') primary: string;
  @ThemeColor('#ffffff', 'لون الخلفيات الداكنة فاتح، ولن يُقرأ النص الأبيض فوقه. اختر درجة أغمق') dark: string;
  /** Against the site's grey text. */
  @ThemeColor('#5a6170', 'خلفية الصفحات غامقة، ولن يُقرأ النص فوقها. اختر درجة أفتح') page: string;
  @IsIn(['', ...WEBSITE_FONTS], { message: 'اختر خط النصوص من القائمة' }) bodyFont: string;
  @IsIn(['', ...WEBSITE_FONTS], { message: 'اختر خط العناوين من القائمة' }) headingFont: string;
  /** The headline font on every heading, not only the home page's. */
  @IsBoolean() allHeadings: boolean;
}
export class WebsiteSeoDto {
  @Text(120) title: string;
  @Text(300) description: string;
  @Photo() image: string;
  @IsBoolean() indexed: boolean;
}
export class WebsiteFeaturesDto {
  @IsBoolean() english: boolean;
  @IsBoolean() urdu: boolean;
  @IsBoolean() sounds: boolean;
  @IsBoolean() cityQuestion: boolean;
  @IsBoolean() offersPopup: boolean;
  @IsBoolean() googleSignIn: boolean;
  @IsBoolean() editRequests: boolean;
}

const Section = (type: () => new () => object) => applyDecorators(IsOptional(), ValidateNested(), Type(type));

export class WebsitePagesDto implements Partial<Record<WebsitePage, WebsitePageDto>> {
  @Section(() => WebsitePageDto) programs?: WebsitePageDto;
  @Section(() => WebsitePageDto) packages?: WebsitePageDto;
  @Section(() => WebsitePageDto) builder?: WebsitePageDto;
  @Section(() => WebsitePageDto) hotels?: WebsitePageDto;
  @Section(() => WebsitePageDto) landmarks?: WebsitePageDto;
  @Section(() => WebsitePageDto) track?: WebsitePageDto;
  @Section(() => WebsitePageDto) services?: WebsitePageDto;
  @Section(() => WebsitePageDto) about?: WebsitePageDto;
  @Section(() => WebsitePageDto) faq?: WebsitePageDto;
  @Section(() => WebsitePageDto) contact?: WebsitePageDto;
  @Section(() => WebsitePageDto) waitlist?: WebsitePageDto;
  @Section(() => WebsitePageDto) chat?: WebsitePageDto;
  @Section(() => WebsitePageDto) complaints?: WebsitePageDto;
  @Section(() => WebsitePageDto) invite?: WebsitePageDto;
}

/** Only the sections sent are saved; each replaces its section whole. */
export class SaveWebsiteSettingsDto {
  @Section(() => WebsiteStatusDto) status?: WebsiteStatusDto;
  @Section(() => WebsiteBookingDto) booking?: WebsiteBookingDto;
  @Section(() => WebsiteBarDto) bar?: WebsiteBarDto;
  @Section(() => WebsitePagesDto) pages?: WebsitePagesDto;
  @IsOptional() @List(() => WebsiteMenuItemDto, 20) menu?: WebsiteMenuItemDto[];
  @Section(() => WebsiteHeroDto) hero?: WebsiteHeroDto;
  @IsOptional() @List(() => WebsiteSectionDto, 30) home?: WebsiteSectionDto[];
  @IsOptional() @List(() => WebsiteStepDto, 6) steps?: WebsiteStepDto[];
  @Section(() => WebsiteNewsDto) news?: WebsiteNewsDto;
  @Section(() => WebsiteContactDto) contact?: WebsiteContactDto;
  @Section(() => WebsiteFooterDto) footer?: WebsiteFooterDto;
  @Section(() => WebsiteBrandDto) brand?: WebsiteBrandDto;
  @Section(() => WebsiteThemeDto) theme?: WebsiteThemeDto;
  @Section(() => WebsiteSeoDto) seo?: WebsiteSeoDto;
  @Section(() => WebsiteFeaturesDto) features?: WebsiteFeaturesDto;
}

export type WebsiteSettings = Required<Omit<SaveWebsiteSettingsDto, 'pages'>> & { pages: Record<WebsitePage, WebsitePageDto> };
export const WEBSITE_SETTING_SECTIONS: Record<keyof WebsiteSettings, string> = {
  status: 'تشغيل الموقع',
  booking: 'الحجز من الموقع',
  bar: 'شريط الإعلان',
  pages: 'الصفحات',
  menu: 'القائمة',
  hero: 'واجهة الرئيسية',
  home: 'أقسام الرئيسية',
  steps: 'خطوات الحجز',
  news: 'شريط الأخبار',
  contact: 'التواصل',
  footer: 'أسفل الموقع',
  brand: 'شعار الموقع',
  theme: 'الألوان والخطوط',
  seo: 'محركات البحث',
  features: 'المزايا',
};

export const WEBSITE_SETTINGS_DEFAULTS: WebsiteSettings = {
  status: { enabled: true, title: '', message: '', showContacts: true },
  booking: { enabled: true, message: '' },
  bar: { enabled: false, text: '', linkLabel: '', linkHref: '', tone: 'navy', startsAt: '', endsAt: '' },
  pages: Object.fromEntries(WEBSITE_PAGES.map((key) => [key, { enabled: true, title: '', lead: '' }])) as WebsiteSettings['pages'],
  menu: [
    { href: '/programs', label: 'البرامج والباقات', visible: true },
    { href: '/packages', label: 'الباقات', visible: true },
    { href: '/hotels', label: 'الفنادق', visible: true },
    { href: '/landmarks', label: 'معالم مكة والمدينة', visible: true },
    { href: '/track', label: 'تتبع رحلتك', visible: true },
    { href: '/services', label: 'خدماتنا', visible: true },
    { href: '/about', label: 'من نحن', visible: true },
    { href: '/account', label: 'حجوزاتي', visible: true },
  ],
  hero: { line1: '', line2: '', lead: '', bookButton: true, whatsappButton: true, trackButton: true, departures: true, search: true, prayer: true },
  home: WEBSITE_HOME_SECTIONS.map((key) => ({ key, visible: true, title: '', lead: '' })),
  steps: [
    { title: 'اختر رحلتك', text: 'حدّد اليوم والاتجاه، وأضف السكن إن احتجته.' },
    { title: 'ادفع كما تحب', text: 'أونلاين من الموقع والتطبيق، أو نقداً في أقرب فرع.' },
    { title: 'استلم تذكرتك', text: 'تجدها في حسابك وفي التطبيق، مع تذكير قبل الانطلاق بموعد ونقطة التجمّع.' },
  ],
  news: { auto: true, items: [] },
  contact: { phone: '', whatsapp: '', email: '', whatsappMessage: '', whatsappButton: true, form: true, x: '', instagram: '', tiktok: '', snapchat: '', facebook: '', youtube: '' },
  footer: {
    about: '',
    copyright: '',
    branches: true,
    apps: true,
    androidUrl: '',
    iosUrl: '',
    columns: [
      {
        title: 'البرامج',
        links: [
          { label: 'برامج مكة المكرمة', href: '/programs?to=makkah' },
          { label: 'برامج المدينة المنورة', href: '/programs?to=madinah' },
          { label: 'باقات شاملة السكن', href: '/programs?type=stay' },
          { label: 'نقل فقط', href: '/programs?type=transport' },
        ],
      },
      {
        title: 'اكتشف',
        links: [
          { label: 'الفنادق والسكن', href: '/hotels' },
          { label: 'معالم مكة والمدينة', href: '/landmarks' },
          { label: 'مسار رحلة المعالم', href: '/landmarks/route' },
          { label: 'تتبع رحلتك', href: '/track' },
        ],
      },
      {
        title: 'الشركة والمساعدة',
        links: [
          { label: 'من نحن وتراخيصنا', href: '/about' },
          { label: 'خدماتنا', href: '/services' },
          { label: 'الأسئلة الشائعة', href: '/faq' },
          { label: 'تواصل واستفسار', href: '/contact' },
          { label: 'الشروط والأحكام', href: '/terms' },
          { label: 'سياسة الخصوصية', href: '/privacy' },
          { label: 'طلب إلغاء', href: '/account/bookings' },
        ],
      },
    ],
  },
  brand: { logo: '', logoWhite: '' },
  theme: { accent: '', primary: '', dark: '', page: '', bodyFont: '', headingFont: '', allHeadings: false },
  seo: { title: '', description: '', image: '', indexed: true },
  features: { english: true, urdu: true, sounds: true, cityQuestion: true, offersPopup: true, googleSignIn: true, editRequests: true },
};

/** The saved document over the defaults: what an older save does not know yet (a new switch, page or section) starts on. */
export function mergeWebsiteSettings(saved: unknown): WebsiteSettings {
  const stored = (saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}) as Partial<WebsiteSettings>;
  const out = structuredClone(WEBSITE_SETTINGS_DEFAULTS);
  const target = out as Record<string, unknown>;
  for (const [key, base] of Object.entries(WEBSITE_SETTINGS_DEFAULTS)) {
    const value = (stored as Record<string, unknown>)[key];
    if (key === 'pages' || value === undefined || value === null) continue;
    if (Array.isArray(base)) {
      if (Array.isArray(value)) target[key] = value;
    } else if (typeof value === 'object') target[key] = { ...base, ...value };
  }
  for (const page of WEBSITE_PAGES) {
    out.pages[page] = { ...out.pages[page], ...(stored.pages?.[page] ?? {}) };
    if (ALWAYS_OPEN.includes(page)) out.pages[page].enabled = true;
  }
  // The site's own links and sections can be hidden, never lost; each appears once.
  const once = <T>(rows: T[], id: (row: T) => string) => rows.filter((row, i) => rows.findIndex((other) => id(other) === id(row)) === i);
  out.menu = once([...out.menu, ...WEBSITE_SETTINGS_DEFAULTS.menu.filter((row) => !out.menu.some((other) => other.href === row.href))], (row) => row.href);
  out.home = once(
    [...out.home.filter((row) => WEBSITE_HOME_SECTIONS.includes(row.key)), ...WEBSITE_SETTINGS_DEFAULTS.home.filter((row) => !out.home.some((other) => other.key === row.key))],
    (row) => row.key,
  );
  return out;
}
