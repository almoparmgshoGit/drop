/**
 * فحص التصاميم: finds what looks like one document's data typed into a print design, instead of a {{field}} filled from
 * the document. A ready PDF opened in the designer brings its sample words in as plain text layers, so a design could
 * print the sample's person, phone and buses on every real letter. A design with an open issue is neither turned on nor
 * printed; staff bind the text, delete it, or confirm the layer as fixed wording.
 *
 * Kept word for word in three places, so the designer, the print pages and the server always agree:
 * backend/src/common/design-check.ts, durob-admin/lib/designCheck.ts, durob-cashier/web/lib/designCheck.ts.
 * No imports, for that reason. The unit tests are in the backend.
 */
export type DesignIssueKind = 'data' | 'row' | 'missing' | 'repeated' | 'picture';

export type DesignIssue = {
  /** The layer to open; null when the whole design misses something. */
  layerId: string | null;
  layer: string;
  kind: DesignIssueKind;
  /** The words found, as typed. */
  text: string;
  message: string;
  /** The field that most likely belongs there. */
  suggest?: string;
  /** Table cell, when the layer is a table. */
  row?: number;
  column?: number;
  /** Staff may declare the layer fixed wording; a missing or doubled part can only be corrected. */
  confirmable: boolean;
};

export type DesignCheckRules = {
  /** Every {{field}} the document fills. */
  fields: readonly string[];
  /** What a design of this document has to show, by any of the fields or blocks named. */
  needs: readonly { label: string; fields?: readonly string[]; blocks?: readonly string[]; list?: string }[];
};

type Cell = { text?: string; colSpan?: number };
type Row = { cells?: Cell[]; header?: boolean; repeat?: string };
type Layer = {
  id?: string;
  type?: string;
  name?: string;
  hidden?: boolean;
  text?: string;
  src?: string;
  w?: number;
  h?: number;
  field?: string;
  block?: string;
  rows?: Row[];
  table?: { columns?: { visible?: boolean; label?: string; labelEn?: string }[] };
  fixedText?: string;
};
export type CheckedDesign = { elements?: unknown; backgroundImage?: string | null; confirmedBackground?: string | null };

const LETTER_NEEDS: DesignCheckRules['needs'] = [
  { label: 'رقم المستند', fields: ['code'], blocks: ['info', 'barcode'] },
  { label: 'اسم المقدَّم إليه', fields: ['partyName'], blocks: ['parties'] },
  { label: 'جدول البنود', list: 'lines', blocks: ['lines'] },
];
/** What each family of designs has to show. */
export const DESIGN_NEEDS = {
  LETTER: LETTER_NEEDS,
  STATEMENT: LETTER_NEEDS,
  VOUCHER: [
    { label: 'رقم السند', fields: ['code'] },
    { label: 'اسم الطرف', fields: ['partyName'] },
    { label: 'المبلغ', fields: ['amount'] },
  ] as DesignCheckRules['needs'],
};

/** One character for one, so a place found in the plain form is the same place in what was typed. */
const plain = (text: string) =>
  text
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي');

/** {{fields}} become a mark of the same length: they are bound, and what is around them is judged without them. */
const BOUND = '\u0001';
const maskFields = (text: string) => text.replace(/\{\{[^{}]*\}\}/g, (m) => BOUND.repeat(m.length));

const MONTHS = 'يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر|محرم|صفر|رجب|شعبان|رمضان|شوال|ذو القعدة|ذو الحجة|ربيع الاول|ربيع الاخر|جمادي الاولي|جمادي الاخرة';
const FIRST_NAMES = new Set(
  plain(
    'محمد احمد خالد سالم سعد سعيد عبدالله عبدالرحمن عبدالعزيز عبدالكريم عبدالإله عبدالمجيد عبدالملك عبداللطيف فهد فيصل سلطان تركي بندر ناصر نايف نواف ماجد مشعل متعب علي عمر عثمان حسن حسين يوسف ابراهيم اسماعيل موسى عيسى يحيى زياد طلال وليد هاني بدر سلمان سليمان صالح حمد حمود حامد محمود مصطفى طارق عادل عماد ياسر ياسين مازن رائد فارس بلال انس حمزة جمال كمال شريف مروان معاذ فاطمة عائشة نورة سارة مريم خديجة هند منيرة لطيفة ريم أمل هدى منى',
  ).split(' '),
);
const CITIES = new Set(plain('الرياض|جدة|مكة|مكة المكرمة|المدينة المنورة|ينبع|الدمام|الخبر|الطائف|تبوك|أبها|بريدة|حائل|نجران|جازان|الأحساء|الجبيل|خميس مشيط|القصيم').split('|'));
/** Words of forms: «توقيع المدير المالي» is not a person and «مكتب الباصات» is not a party. */
const FORM_WORDS = new Set(
  plain(
    'توقيع ختم اسم رقم سجل شعار تاريخ مدير مكتب فرع قسم ادارة عنوان نوع بيان طلب خطاب عرض سعر كشف حساب سند جدول اجمالي مجموع ضريبة مبلغ رصيد شركة مؤسسة فندق عن على في من الى مقدم موافقة اعتماد مصادقة تأكيد استلام محاسب مستلم مورد عميل هاتف جوال بريد صندوق شروط ملاحظات نقل باص باصات سائق رحلة رحلات غرفة غرف حجز دخول خروج عقد مسؤول المسؤول المورد العميل الباصات النقل الفندق الحجوزات الفرع الحسابات الاستئجار التأجير السياحة الرئيسي الرئيسية المحترمين المحترم الفاضل الكرام الجهة المنشأة الايجار الخدمة الخدمات دروب',
  ).split(' '),
);

/** Labels whose value is always the document's own. */
const DATA_LABEL =
  /(رقم الطلب|رقم الخطاب|رقم الكشف|رقم السند|رقم العرض|رقم العقد|رقم الرحلة|رقم المستند|رقم التاكيد|التاريخ|تاريخ [^:]{2,20}|السادة|السيد|مقدم الي|مقد[َّ]*م الي|عناية|الجوال|جوال|الهاتف|هاتف|الرقم الضريبي|السجل التجاري|المدينة|الاسم|اسم [^:]{2,20}|المسؤول|الموظف|المورد|العميل|الفندق|الشركة|الاجمالي|اجمالي [^:]{2,20}|المجموع|المبلغ|العدد|عدد [^:]{2,20}|الفترة|المسار|نوع الباص|نوع الغرفة|الفرع|البريد|الرصيد|اللوحة|السائق)\s*[:：]\s*/;
const UNITS = /^(ر\.?\s?س\.?|ريال|ريالا|سعودي|ليلة|ليالي|باص|غرفة|هـ|م|%)$/;

export type DataText = { match: string; index: number; what: string; suggest?: string };

type Finding = { index: number; length: number; what: string; keys: string[] };
const find = (line: string, pattern: RegExp, what: string, keys: string[] | ((m: string) => string[])): Finding | null => {
  const m = pattern.exec(line);
  if (!m || !m[0].trim()) return null;
  const lead = m[0].length - m[0].trimStart().length;
  const found = m[0].trim();
  return { index: m.index + lead, length: found.length, what, keys: typeof keys === 'function' ? keys(found) : keys };
};

/** Words with their places; the mark of a bound field is no word. */
const wordsOf = (line: string) => [...line.matchAll(/[^\s:،,؛;()\u0001/|·•*_.\-–—…]+/g)].map((m) => ({ text: m[0], index: m.index ?? 0 }));

function person(line: string): Finding | null {
  const words = wordsOf(line);
  if (!words.length || words.length > 8) return null;
  const keys = /عناية/.test(line) ? ['partyAttn', 'contactName'] : ['contactName', 'createdByName'];
  const titled = /(?:^|[\s:،(])(?:ا|د|م)\s?[.]\s?([^\s:.\u0001]{2,})(?:\s+[^\s:.\u0001]{2,})?/.exec(line);
  if (titled && !FORM_WORDS.has(titled[1]) && titled[1] !== 'س') {
    const at = titled.index + titled[0].length - titled[0].trimStart().length;
    return { index: at, length: titled.index + titled[0].length - at, what: 'اسم شخص', keys };
  }
  const nisba = (word?: string) => !!word && /^ال.{3,}ي$/.test(word) && !FORM_WORDS.has(word);
  for (let i = 0; i < words.length; i += 1) {
    const joined = words[i].text === 'عبد' && words[i + 1] ? `عبد${words[i + 1].text}` : words[i].text;
    if (!FIRST_NAMES.has(joined)) continue;
    let end = joined === words[i].text ? i : i + 1;
    // The rest of the name: the family name, up to three more words.
    while (end + 1 < words.length && end - i < 3 && !FORM_WORDS.has(words[end + 1].text)) end += 1;
    const last = words[end];
    if (end > i || words.length === 1 || /[:：]/.test(line)) return { index: words[i].index, length: last.index + last.text.length - words[i].index, what: 'اسم شخص', keys };
  }
  // «فلان الفلاني» with a first name the list does not hold.
  if (words.length >= 2 && words.length <= 3 && !words[0].text.startsWith('ال') && !FORM_WORDS.has(words[0].text) && nisba(words[words.length - 1].text) && /^[\u0600-\u06ff\s]+$/.test(line.trim())) {
    const last = words[words.length - 1];
    return { index: words[0].index, length: last.index + last.text.length - words[0].index, what: 'اسم شخص', keys };
  }
  return null;
}

function party(line: string): Finding | null {
  const m = /(?:^|[\s:،(])((?:شركة|مؤسسة|فندق|مجموعة|مكتب)\s+([^\s:،.()\u0001]+)(?:\s+[^\s:،.()\u0001]+){0,4})/.exec(line);
  if (!m || FORM_WORDS.has(m[2])) return null;
  return { index: m.index + m[0].indexOf(m[1]), length: m[1].length, what: 'اسم جهة', keys: ['partyName'] };
}

/** «5», «5 باصات», «باص 49 راكب»: a count standing by itself. «1.» and «(2)» number a list and are wording. */
function count(line: string): Finding | null {
  const text = line.trim();
  if (!/\d/.test(text) || text.includes(BOUND) || /^\(?\d{1,2}\s?[.)\-–]\)?/.test(text)) return null;
  const letters = wordsOf(text).filter((w) => !/^\d+%?$/.test(w.text));
  if (letters.length > 2 || /[A-Za-z]\d|\d[A-Za-z]/.test(text)) return null;
  return { index: line.indexOf(text), length: text.length, what: 'رقم', keys: [] };
}

function dataInLine(line: string): Finding | null {
  const near = (pattern: RegExp) => pattern.test(line);
  const found =
    find(line, /\[[^\]\n]*[^\s\]][^\]\n]*\]/, 'خانة لم تُربط', []) ??
    find(line, /[\w.+-]+@[\w-]+\.[\w.]+/, 'بريد', ['sellerContacts']) ??
    find(line, /(?<![A-Za-z\d])[A-Za-z]{1,4}(?:-[A-Za-z]{1,2})?[-/]?\d{2,}(?:[-/]\d+)*(?![A-Za-z\d])/, 'رقم مستند', (m) => (/^[DR]\d+$/i.test(m) ? ['tripCode', 'code'] : ['code'])) ??
    find(line, /\d{1,4}\s?[/.\-]\s?\d{1,2}\s?[/.\-]\s?\d{2,4}(?!\d)/, 'تاريخ', near(/قبل|حتي/) ? ['replyBy', 'date', 'issueDate'] : ['date', 'issueDate']) ??
    find(line, new RegExp(`(?:\\d{1,2}\\s+)?(?:${MONTHS})\\s+\\d{4}|\\d{1,2}\\s+(?:${MONTHS})`), 'تاريخ', ['date', 'issueDate']) ??
    find(line, /\+?\d(?:[\s-]?\d){6,}/, 'رقم', (m) => {
      const digits = m.replace(/\D/g, '');
      if (near(/ضريبي/) || (digits.length === 15 && digits.startsWith('3'))) return near(/عميل|مورد/) ? ['partyVat', 'sellerVat'] : ['sellerVat'];
      if (near(/سجل/)) return ['sellerCr'];
      return /^(05|5|9665|009665)/.test(digits) ? ['partyMobile', 'sellerContacts'] : digits.startsWith('9200') || digits.startsWith('01') ? ['sellerContacts'] : ['sellerCr', 'sellerContacts'];
    }) ??
    find(line, /(?<!\d)\d{1,2}:\d{2}(?!\d)/, 'وقت', ['time']) ??
    find(line, /\d{1,3}(?:[,٬]\d{3})+(?:[.٫]\d+)?|\d+[.٫]\d{2}(?!\d)/, 'مبلغ', ['total', 'balance', 'amount']) ??
    find(line, /[^\s\u0001:|]+(?: [^\s\u0001:|]+)?\s*[←→⇐⇒➔]\s*[^\s\u0001:|]+(?: [^\s\u0001:|]+)?/, 'مسار', []) ??
    party(line) ??
    person(line) ??
    count(line);
  if (found) return found;
  if (CITIES.has(line.trim())) return { index: line.length - line.trimStart().length, length: line.trim().length, what: 'مدينة', keys: ['partyCity', 'sellerCity'] };
  // «عناية: قسم الحجوزات»: whatever follows such a label belongs to the document.
  const label = DATA_LABEL.exec(line);
  if (label) {
    const start = label.index + label[0].length;
    const value = line.slice(start).trimEnd();
    if (!value.includes(BOUND) && /[\u0621-\u064aA-Za-z\d]/.test(value) && !UNITS.test(value.trim()))
      return { index: start, length: value.length, what: `قيمة «${label[1]}»`, keys: /عناية/.test(label[1]) ? ['partyAttn'] : /مقد|السادة|المورد|العميل|الفندق|الشركة/.test(label[1]) ? ['partyName'] : /الفرع/.test(label[1]) ? ['branchName'] : /الفترة/.test(label[1]) ? ['period'] : [] };
  }
  return null;
}

/** The first words of a text that look like one document's data, or null for fixed wording. */
export function dataText(text: string, fields: readonly string[] = []): DataText | null {
  const masked = maskFields(plain(text));
  let start = 0;
  for (const line of masked.split('\n')) {
    const found = line.trim() ? dataInLine(line) : null;
    if (found) {
      const index = start + found.index;
      return { index, match: text.slice(index, index + found.length), what: found.what, suggest: found.keys.find((key) => fields.includes(key)) };
    }
    start += line.length + 1;
  }
  return null;
}

/** The typed words of a layer; the confirmation holds only while these stay as they were. */
function typedText(layer: Layer): string {
  if (layer.type === 'text') return layer.text ?? '';
  if (layer.type === 'image') return layer.src ?? '';
  if (layer.type === 'table') return (layer.rows ?? []).map((row) => `${row.repeat ?? ''}|${(row.cells ?? []).map((cell) => cell.text ?? '').join('|')}`).join('\n');
  if (layer.type === 'block') return (layer.table?.columns ?? []).map((col) => `${col.label ?? ''}|${col.labelEn ?? ''}`).join('\n');
  return '';
}

/** «نص ثابت»: a short mark of the layer's words, saved on the layer when staff confirm it. Changing the words voids it. */
export function fixedMark(layer: unknown): string {
  const text = typedText(layer as Layer);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${text.length.toString(36)}-${hash.toString(36)}`;
}

const shorten = (text: string) => (text.length > 60 ? `${text.slice(0, 57)}...` : text);
const layerName = (layer: Layer) => layer.name || (layer.type === 'table' ? 'جدول' : layer.type === 'image' ? 'صورة' : layer.type === 'block' ? 'جزء من المستند' : shorten((layer.text ?? '').split('\n')[0]) || 'نص');
const EXAMPLE = 'يحتوي نص مثال، اربطه بمصدر أو اتركه فارغًا.';

function tableIssues(layer: Layer, rules: DesignCheckRules): DesignIssue[] {
  const rows = layer.rows ?? [];
  const model = rows.findIndex((row) => row.repeat);
  const issues: DesignIssue[] = [];
  rows.forEach((row, r) => {
    const cells = row.cells ?? [];
    const found = cells.map((cell, column) => ({ column, hit: cell.text ? dataText(cell.text, rules.fields) : null })).filter((c) => c.hit);
    const base = { layerId: layer.id ?? null, layer: layerName(layer), row: r };
    if (found.length) {
      const typedRow = !row.header && !row.repeat && found.length > 1;
      issues.push({
        ...base,
        kind: typedRow ? 'row' : 'data',
        column: found[0].column,
        text: shorten(typedRow ? cells.map((cell) => cell.text).filter(Boolean).join(' · ') : found[0].hit!.match),
        message: typedRow ? `الصف ${r + 1} بيانات مكتوبة. احذفه واجعل صفًا واحدًا يتكرر من بيانات المستند.` : `الصف ${r + 1} ${EXAMPLE}`,
        suggest: typedRow || row.repeat ? undefined : found[0].hit!.suggest,
        // Typed records next to the document's own rows are exactly what printed a second table; they are never wording.
        confirmable: !typedRow,
      });
      return;
    }
    // Under the repeated row, a full row of plain words is a leftover record rather than a total.
    const typed = cells.filter((cell) => cell.text?.trim());
    if (model >= 0 && r > model && !row.header && !row.repeat && typed.length > 1 && typed.length >= cells.length / 2 && !typed.some((cell) => cell.text!.includes('{{')))
      issues.push({ ...base, kind: 'row', text: shorten(typed.map((cell) => cell.text).join(' · ')), message: `الصف ${r + 1} صف ثابت بعد الصف المتكرر.`, confirmable: true });
  });
  return issues;
}

/** Everything that keeps a design from being turned on or printed; empty when it is ready. */
export function checkDesign(design: CheckedDesign, rules: DesignCheckRules): DesignIssue[] {
  const layers = (Array.isArray(design.elements) ? (design.elements as Layer[]) : []).filter((layer) => layer && !layer.hidden);
  const issues: DesignIssue[] = [];

  if (design.backgroundImage && design.confirmedBackground !== design.backgroundImage)
    issues.push({
      layerId: null,
      layer: 'صورة الخلفية',
      kind: 'picture',
      text: '',
      message: 'صورة الخلفية تُطبع كما هي ولا يستطيع النظام قراءة ما فيها. تأكد أنها بلا أسماء أو أرقام أو صفوف من نموذج سابق ثم أكّدها.',
      confirmable: true,
    });

  for (const layer of layers) {
    if (layer.fixedText && layer.fixedText === fixedMark(layer)) {
      // Confirmed wording. Typed records stay refused whatever was confirmed.
      if (layer.type === 'table') issues.push(...tableIssues(layer, rules).filter((issue) => !issue.confirmable));
      continue;
    }
    const base = { layerId: layer.id ?? null, layer: layerName(layer) };
    if (layer.type === 'text') {
      const hit = layer.text ? dataText(layer.text, rules.fields) : null;
      if (hit) issues.push({ ...base, kind: 'data', text: shorten(hit.match), message: `${hit.what}: ${EXAMPLE}`, suggest: hit.suggest, confirmable: true });
      const unknown = [...(layer.text ?? '').matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].find((m) => !rules.fields.includes(m[1]));
      if (unknown) issues.push({ ...base, kind: 'data', text: unknown[0], message: 'حقل غير معروف في هذا المستند ويُطبع فارغًا. اختر حقلًا من القائمة.', confirmable: false });
    } else if (layer.type === 'table') {
      issues.push(...tableIssues(layer, rules));
    } else if (layer.type === 'block') {
      const hit = (layer.table?.columns ?? []).filter((col) => col.visible !== false).map((col) => dataText(`${col.label ?? ''}\n${col.labelEn ?? ''}`)).find(Boolean);
      if (hit) issues.push({ ...base, kind: 'data', text: shorten(hit.match), message: 'عنوان عمود يشبه بيانات مستند.', confirmable: true });
    } else if (layer.type === 'image' && layer.src && !layer.src.startsWith('brand:') && (layer.w ?? 0) * (layer.h ?? 0) >= 0.25) {
      issues.push({ ...base, kind: 'picture', text: '', message: 'صورة تغطي جزءًا كبيرًا من الصفحة. تأكد أنها ليست نموذجًا مملوءًا ثم أكّدها.', confirmable: true });
    }
  }

  // The parts a document must show, and its lists drawn once each.
  const bound = new Set<string>();
  const drawn = new Map<string, string[]>();
  const draw = (list: string, id: string) => drawn.set(list, [...(drawn.get(list) ?? []), id]);
  for (const layer of layers) {
    const texts = layer.type === 'text' ? [layer.text ?? ''] : layer.type === 'table' ? (layer.rows ?? []).filter((row) => !row.repeat).flatMap((row) => (row.cells ?? []).map((cell) => cell.text ?? '')) : [];
    for (const text of texts) for (const m of text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)) bound.add(m[1]);
    if ((layer.type === 'qr' || layer.type === 'barcode') && layer.field) bound.add(layer.field);
    if (layer.type === 'block' && layer.block) {
      bound.add(`block:${layer.block}`);
      draw(layer.block, layer.id ?? '');
    }
    if (layer.type === 'table') for (const row of layer.rows ?? []) if (row.repeat) draw(row.repeat, layer.id ?? '');
  }
  for (const [list, ids] of drawn)
    if (ids.length > 1) {
      const layer = layers.find((item) => item.id === ids[ids.length - 1]);
      issues.push({ layerId: ids[ids.length - 1] || null, layer: layer ? layerName(layer) : list, kind: 'repeated', text: '', message: 'هذا الجزء مرسوم أكثر من مرة في التصميم، فتُطبع بياناته مكررة. أبقِ واحدًا فقط.', confirmable: false });
    }
  for (const need of rules.needs) {
    const shown = need.fields?.some((field) => bound.has(field)) || need.blocks?.some((block) => bound.has(`block:${block}`)) || (need.list && drawn.has(need.list));
    if (!shown) issues.push({ layerId: null, layer: need.label, kind: 'missing', text: '', message: need.list ? 'لا يوجد جدول يتكرر صفه من بيانات المستند. أضف «جدول البنود».' : 'غير موجود في التصميم. أضف حقله أو الجزء الذي يعرضه.', confirmable: false });
  }
  return issues;
}
