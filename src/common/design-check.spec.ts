import { checkDesign, dataText, DESIGN_NEEDS, fixedMark } from './design-check';

const FIELDS = ['code', 'date', 'replyBy', 'partyName', 'partyAttn', 'partyMobile', 'partyCity', 'contactName', 'tripCode', 'total', 'sellerVat', 'sellerCr', 'sellerContacts', 'amount'];
const rules = { fields: FIELDS, needs: DESIGN_NEEDS.LETTER };
const text = (value: string, extra = {}) => ({ id: 't', type: 'text', text: value, ...extra });
const block = (name: string) => ({ id: name, type: 'block', block: name });
const base = [block('info'), block('parties'), block('lines')];
const cells = (...values: string[]) => values.map((value) => ({ text: value }));

describe('dataText', () => {
  it.each([
    ['خالد العنزي', 'contactName'],
    ['أ. محمد السالم', 'contactName'],
    ['عبد الله الحربي', 'contactName'],
    ['ظافر الشهراني', 'contactName'],
    ['BR-2612-0007', 'code'],
    ['D014', 'tripCode'],
    ['الرقم الضريبي: 300000000000003', 'sellerVat'],
    ['السجل التجاري ٤٧٠٠٠٠٠٠٠٠', 'sellerCr'],
    ['055 123 4567', 'partyMobile'],
    ['06/12/2026', 'date'],
    ['الرد قبل ١٣/١٢/٢٠٢٦', 'replyBy'],
    ['20 ديسمبر 2026', 'date'],
    ['13,800.00', 'total'],
    ['شركة النور للتجارة', 'partyName'],
    ['السادة: النور', 'partyName'],
    ['الرياض ← المدينة', undefined],
    ['5', undefined],
    ['باص 49 راكب', undefined],
    ['[توقيع مقدم الطلب]', undefined],
  ])('finds data in «%s»', (value, suggest) => {
    expect(dataText(value, FIELDS)).toMatchObject({ suggest });
  });

  it.each([
    'المحاسب', 'المدير المالي', 'توقيع المدير المالي', 'التوقيع: ..............................', 'المبلغ (ر.س)', 'شكرًا لتعاملكم معنا', 'رقم الطلب', 'رقم الطلب: {{code}}',
    'التاريخ: {{date}} · {{time}}', '{{amount}} ر.س', '1. حضور الباص قبل الموعد', 'حضور الباص قبل الموعد بـ 30 دقيقة', 'مبلغًا وقدره', 'السادة المحترمون', 'مكتب الباصات', 'عن شركة دروب الهجرة',
    'يُثبَّت الحجز بعربون 50%، والباقي قبل الخدمة بـ 48 ساعة', 'الرقم الضريبي: {{sellerVat}}\nالسجل التجاري: {{sellerCr}}', 'موافقة المورد', 'QUOTATION', 'البند / الفاتورة', 'طُبع بواسطة: {{contactName}}',
    'ختم الفندق', 'المستلم', 'مقدَّم إلى', 'عناية:', 'أحكام وشروط',
  ])('leaves the wording «%s»', (value) => {
    expect(dataText(value, FIELDS)).toBeNull();
  });

  it('returns the words as typed, in place', () => {
    const value = 'رقم الطلب: BR-٢٦١٢-٠٠٠٧ للباصات';
    const hit = dataText(value, FIELDS)!;
    expect(value.slice(hit.index, hit.index + hit.match.length)).toBe('BR-٢٦١٢-٠٠٠٧');
  });
});

describe('checkDesign', () => {
  it('passes the built-in letter and refuses an empty one', () => {
    expect(checkDesign({ elements: base }, rules)).toEqual([]);
    expect(checkDesign({ elements: [] }, rules).map((i) => i.kind)).toEqual(['missing', 'missing', 'missing']);
  });

  it('stops at sample words until they are confirmed, and again once they change', () => {
    const name = text('خالد العنزي');
    expect(checkDesign({ elements: [...base, name] }, rules)).toMatchObject([{ layerId: 't', kind: 'data', suggest: 'contactName', confirmable: true }]);
    const confirmed = { ...name, fixedText: fixedMark(name) };
    expect(checkDesign({ elements: [...base, confirmed] }, rules)).toEqual([]);
    expect(checkDesign({ elements: [...base, { ...confirmed, text: 'سالم العتيبي' }] }, rules)).toHaveLength(1);
    expect(checkDesign({ elements: [...base, { ...name, hidden: true }] }, rules)).toEqual([]);
  });

  it('never accepts typed records beside the repeated row', () => {
    const table = {
      id: 'tb', type: 'table',
      rows: [
        { header: true, cells: cells('#', 'التاريخ', 'نوع الباص') },
        { cells: cells('1', '20/12/2026', 'باص 49 راكب') },
        { repeat: 'lines', cells: cells('{{n}}', '{{date}}', '{{busType}}') },
        { cells: cells('الإجمالي', '', '{{total}}') },
      ],
    };
    const design = { elements: [block('info'), block('parties'), { ...table, fixedText: fixedMark(table) }] };
    expect(checkDesign(design, rules)).toMatchObject([{ kind: 'row', row: 1, confirmable: false }]);
    expect(checkDesign({ elements: [block('info'), block('parties'), { ...table, rows: table.rows.filter((_, i) => i !== 1) }] }, rules)).toEqual([]);
  });

  it('refuses a list drawn twice', () => {
    const table = { id: 'tb', type: 'table', rows: [{ repeat: 'lines', cells: cells('{{n}}') }] };
    expect(checkDesign({ elements: [...base, table] }, rules)).toMatchObject([{ kind: 'repeated', layerId: 'tb', confirmable: false }]);
  });

  it('asks about an uploaded background once', () => {
    expect(checkDesign({ elements: base, backgroundImage: 'https://a/b' }, rules)).toMatchObject([{ kind: 'picture' }]);
    expect(checkDesign({ elements: base, backgroundImage: 'https://a/b', confirmedBackground: 'https://a/b' }, rules)).toEqual([]);
  });
});
