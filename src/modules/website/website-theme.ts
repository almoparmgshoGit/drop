import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ValidateBy } from 'class-validator';

/** الألوان والخطوط of the website. The site derives every other shade from these (durob-web/lib/theme.ts, same fonts). */
export const WEBSITE_FONTS = [
  'Readex Pro', 'IBM Plex Sans Arabic', 'Cairo', 'Tajawal', 'Almarai', 'Noto Kufi Arabic', 'Noto Sans Arabic', 'Alexandria', 'Rubik', 'Changa', 'Vazirmatn',
  'Reem Kufi', 'El Messiri', 'Baloo Bhaijaan 2', 'Marhey', 'Markazi Text', 'Noto Naskh Arabic', 'Amiri', 'Aref Ruqaa', 'Lalezar',
] as const;

const HEX = /^#[0-9a-f]{6}$/;
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG contrast between two colours, 1 to 21. */
export function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** A #rrggbb colour, or empty for the site's own; `against` is the text or background it must stay readable with. */
export const ThemeColor = (against?: string, message = '') =>
  applyDecorators(
    Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value)),
    ValidateBy({
      name: 'themeColor',
      validator: {
        validate: (value) => value === '' || (typeof value === 'string' && HEX.test(value) && (!against || contrast(value, against) >= 4.5)),
        defaultMessage: (args) => (typeof args?.value === 'string' && HEX.test(args.value) ? message : 'اكتب اللون بهذا الشكل: #C49A4A'),
      },
    }),
  );
