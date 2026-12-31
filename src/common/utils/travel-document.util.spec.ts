import { documentFromCode, documentFromLines, isSaudiIdNumber } from './travel-document.util';

const NOW = new Date('2026-12-31T00:00:00Z');
const PASSPORT = ['P<PAKKHAN<<MOHAMMED<ASLAM<<<<<<<<<<<<<<<<<<<', 'AB12345671PAK8503149M29052023520112345671<<8'];

describe('travel document', () => {
  it('knows a Saudi number by its check digit', () => {
    expect(isSaudiIdNumber('1123456707')).toBe(true);
    expect(isSaudiIdNumber('1123456708')).toBe(false);
    expect(isSaudiIdNumber('3123456707')).toBe(false);
  });

  it('reads the number in an ID barcode, and a national ID is a Saudi', () => {
    expect(documentFromCode(' 1123456707\n', NOW)).toMatchObject({ idNumber: '1123456707', nationality: 'سعودي', name: null });
    expect(documentFromCode('2034567897', NOW)).toMatchObject({ idNumber: '2034567897', nationality: null });
    expect(documentFromCode('ID:2034567897;V2', NOW)).toMatchObject({ idNumber: '2034567897' });
  });

  it('refuses barcodes that are not a document', () => {
    for (const code of ['2034567896', '6281234567890', 'https://example.com/a', 'TKT-1234567890', '0500000000']) expect(documentFromCode(code, NOW)).toBeNull();
  });

  it('reads the two lines of a passport, with or without the break between them', () => {
    const expected = { idNumber: 'AB1234567', name: 'MOHAMMED ASLAM KHAN', gender: 'MALE', nationality: 'باكستاني', expiresOn: '2029-05-20' };
    expect(documentFromLines(`REPUBLIC OF PAKISTAN 1234\n${PASSPORT.join('\n')}`, NOW)).toEqual(expected);
    expect(documentFromCode(PASSPORT.join(''), NOW)).toEqual(expected);
  });

  it('puts right letters taken for digits, and refuses a line whose check digits do not agree', () => {
    expect(documentFromLines([PASSPORT[0], PASSPORT[1].replace('850314', '85O3I4')].join('\n'), NOW)?.idNumber).toBe('AB1234567');
    expect(documentFromLines([PASSPORT[0], PASSPORT[1].replace('AB1234567', 'AB1234667')].join('\n'), NOW)).toBeNull();
  });

  it('takes the holder number from the back of a Saudi card', () => {
    const lines = ['I<SAUX1234567Y12034567897<<<<<', '8503149M2905202PAK<<<<<<<<<<<0', 'KHAN<<MOHAMMED<ASLAM<<<<<<<<<<'];
    expect(documentFromLines(lines.join('\n'), NOW)).toMatchObject({ idNumber: '2034567897', name: 'MOHAMMED ASLAM KHAN', nationality: 'باكستاني', gender: 'MALE' });
  });
});
