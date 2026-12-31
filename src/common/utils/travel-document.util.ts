import { SAUDI_NATIONALITY, cleanIdNumber } from './identity.util';

/**
 * Reads a traveller's details from what a scan of their document gives: the number in an ID card's barcode, or the
 * machine-readable lines («<<<») of a passport (2 × 44) and of an ID card's back (3 × 30), as ICAO 9303 lays them out.
 */
export type TravelDocument = {
  idNumber: string;
  /** As printed in the machine-readable lines (Latin letters); it has no check digit, so the employee reviews it. */
  name: string | null;
  gender: 'MALE' | 'FEMALE' | null;
  nationality: string | null;
  /** YYYY-MM-DD */
  birthDate: string | null;
  /** YYYY-MM-DD */
  expiresOn: string | null;
};

/** Country codes of the nationalities the profile lists; any other is left for the employee to choose. */
const NATIONALITY_OF: Record<string, string> = {
  SAU: SAUDI_NATIONALITY, EGY: 'مصري', PAK: 'باكستاني', SDN: 'سوداني', YEM: 'يمني', IND: 'هندي', BGD: 'بنغلاديشي', IDN: 'إندونيسي', SYR: 'سوري',
  JOR: 'أردني', PSE: 'فلسطيني', LBN: 'لبناني', IRQ: 'عراقي', ARE: 'إماراتي', KWT: 'كويتي', QAT: 'قطري', BHR: 'بحريني', OMN: 'عماني', MAR: 'مغربي',
  DZA: 'جزائري', TUN: 'تونسي', LBY: 'ليبي', MRT: 'موريتاني', SOM: 'صومالي', ETH: 'إثيوبي', ERI: 'إريتري', TCD: 'تشادي', NGA: 'نيجيري', SEN: 'سنغالي',
  TUR: 'تركي', AFG: 'أفغاني', IRN: 'إيراني', MYS: 'ماليزي', PHL: 'فلبيني', NPL: 'نيبالي', LKA: 'سريلانكي',
};

/** A Saudi ID or iqama number: ten digits from 1 or 2, the last one a check on the rest. */
export function isSaudiIdNumber(number: string) {
  if (!/^[12]\d{9}$/.test(number)) return false;
  const sum = [...number].reduce((total, char, index) => {
    const digit = Number(char) * (index % 2 ? 1 : 2);
    return total + (digit > 9 ? digit - 9 : digit);
  }, 0);
  return sum % 10 === 0;
}

const WEIGHTS = [7, 3, 1];
const valueOf = (char: string) => (char === '<' ? 0 : /\d/.test(char) ? Number(char) : char.charCodeAt(0) - 55);
const checkDigit = (text: string) => String([...text].reduce((sum, char, index) => sum + valueOf(char) * WEIGHTS[index % 3], 0) % 10);
const checks = (text: string, digit: string) => checkDigit(text) === digit;

/** Letters a camera takes for digits and the other way round, put right where only one of the two can stand. */
const TO_DIGIT: Record<string, string> = { O: '0', Q: '0', D: '0', I: '1', L: '1', Z: '2', S: '5', G: '6', B: '8' };
const TO_LETTER: Record<string, string> = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '6': 'G', '8': 'B' };
const digits = (text: string) => text.replace(/[OQDILZSGB]/g, (char) => TO_DIGIT[char]);
const letters = (text: string) => text.replace(/[012568]/g, (char) => TO_LETTER[char]);

const pad = (line: string, length: number) => line.padEnd(length, '<').slice(0, length);

function dateOf(text: string, now: Date) {
  if (!/^\d{6}$/.test(text)) return null;
  const [year, month, day] = [2000 + Number(text.slice(0, 2)), Number(text.slice(2, 4)), Number(text.slice(4))];
  const date = new Date(Date.UTC(year, month - 1, day));
  // A document's expiry is never far off: a year read beyond that is a misread one.
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && year < now.getUTCFullYear() + 30 ? date.toISOString().slice(0, 10) : null;
}

/** The lines give a birth year in two digits: the latest one that has already come (850314 is 1985, 200101 is 2020). */
function birthOf(text: string, now: Date) {
  if (!/^\d{6}$/.test(text)) return null;
  const [year, month, day] = [2000 + Number(text.slice(0, 2)), Number(text.slice(2, 4)), Number(text.slice(4))];
  const on = (value: number) => new Date(Date.UTC(value, month - 1, day));
  const date = on(year) > now ? on(year - 100) : on(year);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
}

const genderOf = (char: string) => (char === 'M' ? ('MALE' as const) : char === 'F' ? ('FEMALE' as const) : null);

/** «KHAN<<MOHAMMED<ASLAM» → «MOHAMMED ASLAM KHAN»: given names first, as people are called. */
function nameOf(text: string) {
  const [family, given = ''] = letters(text).replace(/<+$/, '').split('<<');
  const name = `${given} ${family}`.replace(/</g, ' ').replace(/\s+/g, ' ').trim();
  return /^[A-Z ]{2,}$/.test(name) ? name : null;
}

/** The number, birth date and expiry each carry a check digit; the lines are accepted only when all three agree. */
function passport(first: string, second: string, now: Date): TravelDocument | null {
  const line = pad(second, 44);
  const [birth, birthCheck, expiry, expiryCheck, numberCheck] = [line.slice(13, 19), line[19], line.slice(21, 27), line[27], line[9]].map(digits);
  const number = line.slice(0, 9);
  if (!checks(number, numberCheck) || !checks(birth, birthCheck) || !checks(expiry, expiryCheck)) return null;
  const idNumber = number.replace(/</g, '');
  if (idNumber.length < 5) return null;
  return { idNumber, name: nameOf(pad(first, 44).slice(5)), gender: genderOf(line[20]), nationality: NATIONALITY_OF[letters(line.slice(10, 13))] ?? null, birthDate: birthOf(birth, now), expiresOn: dateOf(expiry, now) };
}

function card(first: string, second: string, third: string, now: Date): TravelDocument | null {
  const [top, middle] = [pad(first, 30), pad(second, 30)];
  const [birth, birthCheck, expiry, expiryCheck] = [middle.slice(0, 6), middle[6], middle.slice(8, 14), middle[14]].map(digits);
  if (!checks(birth, birthCheck) || !checks(expiry, expiryCheck)) return null;
  // A Saudi card carries the holder's ten-digit number beside, or in place of, the card's own.
  const own = [top.slice(15), top.slice(5, 15)].map(saudiNumberIn).find(Boolean);
  const cardNumber = checks(top.slice(5, 14), digits(top[14])) ? top.slice(5, 14).replace(/</g, '') : '';
  const idNumber = own ?? cardNumber;
  if (idNumber.length < 5) return null;
  return { idNumber, name: nameOf(third), gender: genderOf(middle[7]), nationality: NATIONALITY_OF[letters(middle.slice(15, 18))] ?? null, birthDate: birthOf(birth, now), expiresOn: dateOf(expiry, now) };
}

/** The one Saudi ID number inside a longer text; none when there are two different ones to choose from. */
function saudiNumberIn(text: string) {
  const found = new Set([...text.matchAll(/(?=([12]\d{9}))/g)].map((match) => match[1]).filter(isSaudiIdNumber));
  return found.size === 1 ? [...found][0] : undefined;
}

/** Finds the machine-readable lines among the lines a photo was read into. */
export function documentFromLines(text: string, now = new Date()): TravelDocument | null {
  const lines = text.toUpperCase().split(/\r?\n/).map((line) => line.replace(/[^A-Z0-9<]/g, '')).filter((line) => line.length >= 15);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const [first, second, third = ''] = lines.slice(index, index + 3);
    const found = (second.length > 27 && passport(first, second, now)) || (third && card(first, second, third, now));
    if (found) return found;
  }
  return null;
}

/** What a barcode, or a reader that types what it reads, gave. Null when it carries no document's number. */
export function documentFromCode(raw: string, now = new Date()): TravelDocument | null {
  const only = (idNumber: string, nationality: string | null = null): TravelDocument => ({ idNumber, name: null, gender: null, nationality, birthDate: null, expiresOn: null });
  const lines = documentFromLines(raw, now);
  if (lines) return lines;
  const compact = cleanIdNumber(raw).replace(/[^A-Z0-9<]/g, '');
  // A reader may send the lines as one run, without the breaks between them.
  if (compact.length === 88) return passport(compact.slice(0, 44), compact.slice(44), now);
  if (compact.length === 90) return card(compact.slice(0, 30), compact.slice(30, 60), compact.slice(60), now);
  const number = isSaudiIdNumber(compact) ? compact : /^\d{10}$/.test(compact) ? undefined : saudiNumberIn(cleanIdNumber(raw));
  if (number) return only(number, number[0] === '1' ? SAUDI_NATIONALITY : null);
  return /^[A-Z]{1,2}\d{6,8}$/.test(compact) ? only(compact) : null;
}
