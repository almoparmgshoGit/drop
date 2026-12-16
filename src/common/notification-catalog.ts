/** Every value a template may use; the panel builds its insert buttons and preview from these. */
const VARIABLES = {
  userName: { label: 'اسم المستلم', example: 'عبدالله محمد' },
  tripCode: { label: 'رقم الرحلة', example: 'T-1024' },
  origin: { label: 'مدينة الانطلاق', example: 'الرياض' },
  destination: { label: 'الوجهة', example: 'مكة المكرمة' },
  departureDate: { label: 'تاريخ الانطلاق', example: 'الخميس، 12 مارس' },
  departureTime: { label: 'وقت الانطلاق', example: '21:30' },
  hijriDate: { label: 'التاريخ الهجري', example: '22 رمضان 1448 هـ' },
  oldDepartureDate: { label: 'تاريخ الانطلاق السابق', example: 'الأربعاء، 11 مارس' },
  oldDepartureTime: { label: 'وقت الانطلاق السابق', example: '21:00' },
  bookingReference: { label: 'رقم الحجز', example: 'DH-2611-0123' },
  seats: { label: 'أرقام المقاعد', example: '4، 5' },
  passengerCount: { label: 'عدد المسافرين', example: '2' },
  boardingPoint: { label: 'نقطة التجمع', example: 'فرع الرياض' },
  boardingTime: { label: 'وقت التجمع', example: '21:00' },
  oldBoardingPoint: { label: 'نقطة التجمع السابقة', example: 'فرع العليا' },
  oldBoardingTime: { label: 'وقت التجمع السابق', example: '20:30' },
  totalPrice: { label: 'إجمالي الحجز', example: '360 ر.س' },
  refundAmount: { label: 'المبلغ المسترد', example: '320 ر.س' },
  passengerName: { label: 'اسم المسافر', example: 'سارة أحمد' },
  oldSeat: { label: 'المقعد السابق', example: '4' },
  newSeat: { label: 'المقعد الجديد', example: '9' },
  seatNumber: { label: 'رقم المقعد', example: '4' },
  hotelName: { label: 'اسم الفندق', example: 'فندق النور' },
  roomNumber: { label: 'رقم الغرفة', example: '305' },
  message: { label: 'نص رسالة الطاقم', example: 'تأخر الانطلاق 30 دقيقة' },
  amount: { label: 'المبلغ', example: '100 ر.س' },
  walletBalance: { label: 'رصيد المحفظة بعد العملية', example: '220 ر.س' },
  points: { label: 'عدد النقاط', example: '150' },
  pointsChange: { label: 'تغير النقاط بالإشارة', example: '+150' },
  pointsBalance: { label: 'رصيد النقاط بعد العملية', example: '1240' },
  bonusName: { label: 'سبب المكافأة', example: 'مكافأة دعوة صديق' },
  voucherName: { label: 'اسم القسيمة', example: 'قسيمة 50 ريال' },
  voucherCode: { label: 'رمز القسيمة', example: 'LY1A2B3C4D5E' },
  voucherValue: { label: 'قيمة القسيمة', example: '50 ر.س' },
  customerName: { label: 'اسم العميل', example: 'خالد سعيد' },
  customerPhone: { label: 'جوال العميل', example: '+966551234567' },
  cancelReason: { label: 'سبب طلب الإلغاء', example: 'تغيرت خطة السفر' },
  reviewNote: { label: 'ملاحظة الإدارة للعميل (تختفي إن كانت فارغة)', example: 'نأمل خدمتكم في رحلة قادمة' },
  refundMethod: { label: 'وجهة الاسترداد', example: 'مدى' },
  reporterName: { label: 'اسم مقدم البلاغ', example: 'سالم المشرف' },
  reportType: { label: 'نوع البلاغ', example: 'عطل في الحافلة' },
  reportDetails: { label: 'تفاصيل البلاغ', example: 'عطل في التكييف' },
  reportCode: { label: 'رقم البلاغ', example: 'BL-0012' },
  reportCategory: { label: 'نوع البلاغ العام', example: 'طلب مساعدة' },
  reportStatus: { label: 'حالة البلاغ الجديدة (تختفي إن لم تتغير)', example: 'قيد المعالجة' },
  updateNote: { label: 'نص التحديث (يختفي إن كان فارغًا)', example: 'تم إرسال حافلة بديلة' },
  currentPoint: { label: 'النقطة الحالية للحافلة', example: 'فرع الرياض' },
  complaintReference: { label: 'رقم الشكوى', example: 'HC-17' },
  complaintSubject: { label: 'موضوع الشكوى', example: 'نظافة الغرفة' },
  complaintAuthor: { label: 'مسجل الشكوى', example: 'منى الموظفة' },
  complaintResolution: { label: 'رد الإدارة على الشكوى', example: 'تم إصلاح التكييف والاعتذار من الفندق' },
  complaintCategory: { label: 'نوع الشكوى', example: 'المشرف' },
  roommates: { label: 'أسماء من يشاركون الغرفة', example: 'خالد سعيد، فهد علي' },
  boardingOpensTime: { label: 'وقت فتح الصعود', example: '19:30' },
  boardingClosesTime: { label: 'وقت إغلاق الصعود', example: '22:30' },
  senderName: { label: 'اسم المرسل', example: 'سالم المشرف' },
  channelName: { label: 'اسم قناة اللاسلكي', example: 'غرفة العمليات' },
  remainingAmount: { label: 'المتبقي بعد الدفعة', example: '40 ر.س' },
  custodyNumber: { label: 'رقم العهدة', example: 'CU-031' },
  stopReason: { label: 'سبب توقف الرحلة', example: 'عطل في الحافلة' },
  custodyPurpose: { label: 'غرض العهدة', example: 'مصاريف رحلة (ديزل + وجبات)' },
  spentAmount: { label: 'المصروف الفعلي', example: '250 ر.س' },
  returnedAmount: { label: 'المبلغ المرتجع', example: '50 ر.س' },
  voidReason: { label: 'سبب الإلغاء', example: 'الفاتورة غير واضحة' },
  branchName: { label: 'اسم الفرع', example: 'فرع الحدائق' },
  assignedBy: { label: 'اسم الموظف المحوِّل', example: 'سارة أحمد' },
  assignNote: { label: 'ملاحظة إسناد التحصيل (تختفي إن كانت فارغة)', example: 'العميل يدفع عند الصعود' },
  businessDate: { label: 'تاريخ الصندوق', example: '2026-10-24' },
  differenceAmount: { label: 'فرق الإقفال بالإشارة', example: '-20 ر.س' },
  carriedAmount: { label: 'رصيد آخر إقفال', example: '1810 ر.س' },
  stopName: { label: 'اسم المحطة', example: 'حي الشرم' },
  etaText: { label: 'موعد الوصول التقريبي', example: 'بعد نحو 10 دقائق' },
  minutes: { label: 'عدد الدقائق', example: '30' },
  newValue: { label: 'القيمة الجديدة التي كتبها المرسل', example: 'الساعة 23:30' },
  couponCode: { label: 'رمز الكوبون', example: 'MADINAH10' },
  nextPoints: { label: 'النقاط المتبقية للصعود', example: 'فرع الخرج (09:30)، فرع الدلم (10:15)' },
  employeeName: { label: 'اسم الموظف', example: 'سالم المشرف' },
  crewRole: { label: 'دوره في الرحلة', example: 'مشرف' },
  releaseReason: { label: 'سبب طلب التخلي', example: 'ظرف عائلي طارئ' },
  decisionNote: { label: 'ملاحظة الإدارة على القرار (تختفي إن كانت فارغة)', example: 'نرجو الإبلاغ مبكرًا في المرات القادمة' },
  penaltyType: { label: 'نوع الجزاء', example: 'إنذار' },
  penaltyDetails: { label: 'تفاصيل الجزاء وسببه', example: 'خصم من الراتب بمبلغ 200 ر.س. السبب: التخلي عن الرحلة قبل موعدها بساعات' },
  leaveType: { label: 'نوع الإجازة', example: 'إجازة سنوية' },
  leavePeriod: { label: 'فترة الإجازة', example: 'من 2026-12-01 إلى 2026-12-10' },
  leaveDays: { label: 'عدد أيام الإجازة', example: '10' },
  advanceNumber: { label: 'رقم السلفة', example: 'AD-012' },
  installmentText: { label: 'أقساط السلفة', example: '6 أقساط شهرية بمبلغ 500 ر.س تبدأ من 2026-12' },
  payrollMonth: { label: 'شهر الراتب', example: '2026-11' },
  netSalary: { label: 'صافي الراتب', example: '7,450 ر.س' },
  adjustmentLabel: { label: 'نوع الإضافة أو الخصم', example: 'خصم غياب' },
  adjustmentDetails: { label: 'تفاصيل الإضافة أو الخصم وسببها', example: 'يومان. السبب: غياب دون عذر' },
  supervisorName: { label: 'اسم مشرف الرحلة', example: 'سالم المشرف' },
  supervisorPhone: { label: 'جوال مشرف الرحلة', example: '+966551234567' },
  boardingMapLink: { label: 'رابط موقع نقطة التجمع على الخريطة', example: 'https://www.google.com/maps/search/?api=1&query=24.7136,46.6753' },
  trackingLink: { label: 'رابط تتبع الحافلة للأهل', example: 'https://durobalhijrah.tech/track/AbC123' },
  remittanceNumber: { label: 'رقم التوريد', example: 'TR-0006' },
  remittanceMethod: { label: 'طريقة التوريد', example: 'تسليم نقدي للمالك' },
  rejectReason: { label: 'سبب عدم الاستلام', example: 'لم يصلني أي مبلغ' },
  monthName: { label: 'الشهر', example: 'نوفمبر 2026' },
  cityName: { label: 'اسم المدينة', example: 'ينبع' },
  boxName: { label: 'اسم الصندوق', example: 'صندوق ينبع' },
  receivedAmount: { label: 'المبلغ المستلَم بعد العد', example: '980 ر.س' },
  capAmount: { label: 'سقف الصندوق', example: '20,000 ر.س' },
  expenseDescription: { label: 'وصف المصروف', example: 'صيانة مكيف الفرع' },
  decisionLabel: { label: 'القرار', example: 'اعتُمد' },
  checkInDate: { label: 'تاريخ الدخول إلى الفندق', example: '2026-12-01' },
  nights: { label: 'عدد الليالي', example: '3' },
  marketerName: { label: 'اسم المسوّق وكوده', example: 'ناصر (DRB-NAS)' },
} as const;

export type NotificationVariable = keyof typeof VARIABLES;

/** Most gaps read better as a dash, but a note nobody wrote should simply not be there. */
const OPTIONAL_VARIABLES: NotificationVariable[] = ['reviewNote', 'reportStatus', 'updateNote', 'decisionNote', 'assignNote'];
export type NotificationAudience = 'PASSENGER' | 'STAFF';
export const MESSAGE_LANGUAGES = ['ar', 'en', 'ur'] as const;
export type MessageLanguage = (typeof MESSAGE_LANGUAGES)[number];

const TRIP: NotificationVariable[] = ['userName', 'tripCode', 'origin', 'destination', 'departureDate', 'departureTime', 'hijriDate'];
const BOOKING: NotificationVariable[] = [...TRIP, 'bookingReference', 'seats', 'passengerCount', 'boardingPoint', 'boardingTime', 'totalPrice'];
const STAFF_BOOKING: NotificationVariable[] = [...BOOKING, 'customerName', 'customerPhone'];

interface CatalogEntry {
  audience: NotificationAudience;
  group: string;
  label: string;
  trigger: string;
  title: string;
  body: string;
  variables: NotificationVariable[];
  /** Sent from the supervisor's app at their choosing; everything else follows from an action in the system. */
  crewManual?: boolean;
  /** Filled by the sender each time: a template without it would say nothing. */
  requires?: NotificationVariable[];
  /** Written by staff per send, so the template only shapes its WhatsApp form. */
  campaign?: boolean;
  /** Worth nothing after this long. Undelivered WhatsApp messages give up. */
  expiresMinutes?: number;
  /** Wording for customers who chose another language. Arabic stays the entry's own text. */
  translations?: Partial<Record<Exclude<MessageLanguage, 'ar'>, { title: string; body: string }>>;
}

const LIVE_ALERT_EXPIRES_MINUTES = 30;

/**
 * One entry per action that notifies someone. Staff notes, national ids and costs are left out of the
 * passenger entries on purpose, so a template can never expose them to a customer.
 */
export const NOTIFICATION_CATALOG = {
  BOOKING_CONFIRMED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تأكيد الحجز',
    trigger: 'عند إتمام العميل للحجز',
    title: 'تم تأكيد حجزك',
    body: 'حجزك {{bookingReference}} لرحلة {{origin}} ← {{destination}} يوم {{departureDate}} الساعة {{departureTime}} مؤكد والتذكرة جاهزة.',
    variables: BOOKING,
    translations: {
      en: { title: 'Your booking is confirmed', body: 'Your booking {{bookingReference}} for the trip {{origin}} → {{destination}} on {{departureDate}} at {{departureTime}} is confirmed and your ticket is ready.' },
      ur: { title: 'آپ کی بکنگ کنفرم ہو گئی', body: 'سفر {{origin}} ← {{destination}} کے لیے آپ کی بکنگ {{bookingReference}}، بتاریخ {{departureDate}} بوقت {{departureTime}}، کنفرم ہے اور ٹکٹ تیار ہے۔' },
    },
  },
  PASSENGER_DETAILS_UPDATED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تعديل بيانات مسافر',
    trigger: 'عند تعديل اسم المسافر أو جواله من لوحة التحكم',
    title: 'تم تحديث بيانات المسافر',
    body: 'تم تحديث بيانات المسافر {{passengerName}} في الحجز {{bookingReference}}.',
    variables: [...BOOKING, 'passengerName'],
    translations: {
      en: { title: 'Passenger details updated', body: 'The details of passenger {{passengerName}} in booking {{bookingReference}} have been updated.' },
      ur: { title: 'مسافر کی تفصیلات اپ ڈیٹ ہو گئیں', body: 'بکنگ {{bookingReference}} میں مسافر {{passengerName}} کی تفصیلات اپ ڈیٹ کر دی گئی ہیں۔' },
    },
  },
  PASSENGERS_ADDED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'إضافة مسافرين للحجز',
    trigger: 'عند إضافة مسافرين إلى حجز من لوحة التحكم',
    title: 'تمت إضافة مسافرين إلى حجزك',
    body: 'تمت إضافة {{passengerName}} إلى الحجز {{bookingReference}}. افتح الحجز لرؤية التذاكر.',
    variables: [...BOOKING, 'passengerName'],
    translations: {
      en: { title: 'Travellers added to your booking', body: '{{passengerName}} added to booking {{bookingReference}}. Open the booking to see the tickets.' },
      ur: { title: 'آپ کی بکنگ میں مسافر شامل کیے گئے', body: 'بکنگ {{bookingReference}} میں {{passengerName}} کو شامل کر دیا گیا ہے۔ ٹکٹ دیکھنے کے لیے بکنگ کھولیں۔' },
    },
  },
  SEAT_CHANGED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تغيير المقعد',
    trigger: 'عند تغيير مقعد مسافر من لوحة التحكم',
    title: 'تم تغيير مقعدك',
    body: 'تم تغيير مقعد {{passengerName}} من {{oldSeat}} إلى {{newSeat}} في الحجز {{bookingReference}}. افتح تذكرتك الجديدة.',
    variables: [...BOOKING, 'passengerName', 'oldSeat', 'newSeat'],
    translations: {
      en: { title: 'Your seat has changed', body: 'The seat of {{passengerName}} in booking {{bookingReference}} has changed from {{oldSeat}} to {{newSeat}}. Please open your new ticket.' },
      ur: { title: 'آپ کی سیٹ تبدیل ہو گئی', body: 'بکنگ {{bookingReference}} میں {{passengerName}} کی سیٹ {{oldSeat}} سے بدل کر {{newSeat}} کر دی گئی ہے۔ اپنا نیا ٹکٹ کھولیں۔' },
    },
  },
  BOARDING_POINT_CHANGED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تغيير نقطة التجمع',
    trigger: 'عند تغيير نقطة تجمع الحجز من لوحة التحكم',
    title: 'تغيرت نقطة التجمع',
    body: 'أصبحت نقطة تجمع حجزك {{bookingReference}} هي {{boardingPoint}} الساعة {{boardingTime}}.',
    variables: [...BOOKING, 'oldBoardingPoint', 'oldBoardingTime'],
    translations: {
      en: { title: 'Your meeting point has changed', body: 'The meeting point for your booking {{bookingReference}} is now {{boardingPoint}} at {{boardingTime}}.' },
      ur: { title: 'جمع ہونے کا مقام تبدیل ہو گیا', body: 'آپ کی بکنگ {{bookingReference}} کے لیے جمع ہونے کا مقام اب {{boardingPoint}} ہے، وقت {{boardingTime}}۔' },
    },
  },
  PASSENGER_BOARDED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تسجيل صعود مسافر',
    trigger: 'عند مسح التذكرة أو تسجيل الصعود يدويًا',
    title: 'تم تسجيل الصعود',
    body: 'تم تسجيل صعود {{passengerName}} إلى الحافلة على المقعد {{seatNumber}}. رحلة موفقة.',
    variables: [...BOOKING, 'passengerName', 'seatNumber'],
    translations: {
      en: { title: 'Boarding recorded', body: '{{passengerName}} has boarded the bus in seat {{seatNumber}}. Have a safe journey.' },
      ur: { title: 'سواری درج ہو گئی', body: '{{passengerName}} کی بس میں سواری سیٹ {{seatNumber}} پر درج ہو گئی ہے۔ آپ کا سفر بخیر ہو۔' },
    },
  },
  ROOM_ASSIGNED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تسكين في غرفة',
    trigger: 'عند تسكين مسافر في غرفة من تطبيق المشرف أو لوحة التحكم',
    title: 'تم تحديد غرفتك',
    body: 'تم تسكين {{passengerName}} في الغرفة {{roomNumber}} بفندق {{hotelName}}.',
    variables: [...BOOKING, 'passengerName', 'hotelName', 'roomNumber'],
    translations: {
      en: { title: 'Your room has been assigned', body: '{{passengerName}} has been assigned room {{roomNumber}} at {{hotelName}}.' },
      ur: { title: 'آپ کا کمرہ طے ہو گیا', body: '{{passengerName}} کو ہوٹل {{hotelName}} میں کمرہ {{roomNumber}} دیا گیا ہے۔' },
    },
  },
  ROOM_UNASSIGNED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'إلغاء التسكين',
    trigger: 'عند إلغاء تسكين مسافر أو إلغاء حجز الفندق',
    title: 'تغير تسكينك',
    body: 'أُلغي تسكين {{passengerName}} في الغرفة {{roomNumber}}، وستُحدد غرفة جديدة.',
    variables: [...BOOKING, 'passengerName', 'hotelName', 'roomNumber'],
    translations: {
      en: { title: 'Your room has changed', body: '{{passengerName}} is no longer assigned to room {{roomNumber}}. A new room will be assigned.' },
      ur: { title: 'آپ کی رہائش میں تبدیلی', body: 'کمرہ {{roomNumber}} میں {{passengerName}} کی رہائش منسوخ کر دی گئی ہے، نیا کمرہ جلد طے کیا جائے گا۔' },
    },
  },
  ROOMMATES_UPDATED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'شركاء الغرفة',
    trigger: 'عند تسكين مسافر في غرفة يشاركه فيها مسافرون من حجز آخر، ويصل لكل من في الغرفة',
    title: 'من يشاركك الغرفة {{roomNumber}}',
    body: 'يشارك {{passengerName}} الغرفة {{roomNumber}} بفندق {{hotelName}} مع: {{roommates}}. نتمنى لكم إقامة طيبة.',
    variables: [...BOOKING, 'passengerName', 'hotelName', 'roomNumber', 'roommates'],
    translations: {
      en: { title: 'Who shares room {{roomNumber}} with you', body: '{{passengerName}} shares room {{roomNumber}} at {{hotelName}} with: {{roommates}}. We wish you a pleasant stay.' },
      ur: { title: 'کمرہ {{roomNumber}} میں آپ کے ساتھی', body: 'ہوٹل {{hotelName}} کے کمرہ {{roomNumber}} میں {{passengerName}} کے ساتھ: {{roommates}}۔ آپ کا قیام خوشگوار ہو۔' },
    },
  },
  CUSTOMER_COMPLAINT_RESOLVED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'الرد على شكوى من التطبيق',
    trigger: 'عند رد الإدارة على شكوى أرسلها العميل عن التطبيق أو رحلة أو مشرف',
    title: 'رددنا على شكواك',
    body: 'شكواك {{complaintReference}} ({{complaintCategory}}): {{complaintResolution}}',
    variables: ['userName', 'complaintReference', 'complaintCategory', 'complaintResolution'],
    translations: {
      en: { title: 'We have responded to your complaint', body: 'Your complaint {{complaintReference}}: {{complaintResolution}}' },
      ur: { title: 'آپ کی شکایت کا جواب', body: 'آپ کی شکایت {{complaintReference}}: {{complaintResolution}}' },
    },
  },
  CUSTOMER_COMPLAINT_REPLY: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'رسالة من الدعم على شكوى',
    trigger: 'عند رد موظف الدعم على شكوى العميل دون إغلاقها',
    title: 'رد جديد على شكواك',
    body: 'شكواك {{complaintReference}} ({{complaintCategory}}): {{complaintResolution}}',
    variables: ['userName', 'complaintReference', 'complaintCategory', 'complaintResolution'],
    translations: {
      en: { title: 'New reply on your complaint', body: 'Your complaint {{complaintReference}}: {{complaintResolution}}' },
      ur: { title: 'آپ کی شکایت پر نیا جواب', body: 'آپ کی شکایت {{complaintReference}}: {{complaintResolution}}' },
    },
  },
  HOTEL_COMPLAINT_RESOLVED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'الرد على شكوى فندق',
    trigger: 'عند إغلاق شكوى أرسلها العميل من التطبيق',
    title: 'تم الرد على شكواك',
    body: 'شكواك {{complaintReference}} عن {{hotelName}}: {{complaintResolution}}',
    variables: [...BOOKING, 'hotelName', 'complaintReference', 'complaintSubject', 'complaintResolution'],
    translations: {
      en: { title: 'We have responded to your complaint', body: 'Your complaint {{complaintReference}} about {{hotelName}}: {{complaintResolution}}' },
      ur: { title: 'آپ کی شکایت کا جواب', body: 'ہوٹل {{hotelName}} کے بارے میں آپ کی شکایت {{complaintReference}}: {{complaintResolution}}' },
    },
  },
  CANCELLATION_REQUESTED: {
    audience: 'PASSENGER',
    group: 'الإلغاء والاسترداد',
    label: 'استلام طلب الإلغاء',
    trigger: 'عند إرسال العميل طلب إلغاء',
    title: 'استلمنا طلب الإلغاء',
    body: 'طلب إلغاء الحجز {{bookingReference}} قيد المراجعة، وسنبلغك بالنتيجة.',
    variables: BOOKING,
    translations: {
      en: { title: 'We received your cancellation request', body: 'Your request to cancel booking {{bookingReference}} is under review. We will let you know the outcome.' },
      ur: { title: 'منسوخی کی درخواست موصول ہو گئی', body: 'بکنگ {{bookingReference}} کی منسوخی کی درخواست زیرِ غور ہے، نتیجے سے ہم آپ کو آگاہ کریں گے۔' },
    },
  },
  CANCELLATION_REJECTED: {
    audience: 'PASSENGER',
    group: 'الإلغاء والاسترداد',
    label: 'رفض طلب الإلغاء',
    trigger: 'عند رفض الموظف طلب الإلغاء',
    title: 'تعذر قبول طلب الإلغاء',
    body: 'تعذر قبول طلب إلغاء الحجز {{bookingReference}}، وحجزك ما زال مؤكدًا. {{reviewNote}}',
    variables: [...BOOKING, 'reviewNote'],
    translations: {
      en: { title: 'Cancellation request not accepted', body: 'We could not accept your request to cancel booking {{bookingReference}}, and your booking is still confirmed. {{reviewNote}}' },
      ur: { title: 'منسوخی کی درخواست قبول نہیں ہو سکی', body: 'بکنگ {{bookingReference}} کی منسوخی کی درخواست قبول نہیں ہو سکی، اور آپ کی بکنگ بدستور کنفرم ہے۔ {{reviewNote}}' },
    },
  },
  BOOKING_EDIT_REQUEST_DONE: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تنفيذ طلب تعديل الحجز',
    trigger: 'عند تنفيذ الموظف طلب تعديل الحجز المرسل من الموقع',
    title: 'تم تعديل حجزك',
    body: 'تم تنفيذ طلب تعديل الحجز {{bookingReference}}، وتجد الحجز المعدّل في حجوزاتك. {{reviewNote}}',
    variables: [...BOOKING, 'reviewNote'],
    translations: {
      en: { title: 'Your booking was changed', body: 'Your request to change booking {{bookingReference}} has been completed; find the updated booking in your bookings. {{reviewNote}}' },
      ur: { title: 'آپ کی بکنگ تبدیل ہو گئی', body: 'بکنگ {{bookingReference}} میں تبدیلی کی درخواست مکمل ہو گئی، تبدیل شدہ بکنگ آپ کی بکنگز میں موجود ہے۔ {{reviewNote}}' },
    },
  },
  BOOKING_EDIT_REQUEST_REJECTED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'رفض طلب تعديل الحجز',
    trigger: 'عند رفض الموظف طلب تعديل الحجز المرسل من الموقع',
    title: 'تعذر تعديل حجزك',
    body: 'تعذر تنفيذ طلب تعديل الحجز {{bookingReference}}، وحجزك باقٍ كما هو. {{reviewNote}}',
    variables: [...BOOKING, 'reviewNote'],
    translations: {
      en: { title: 'Booking change not possible', body: 'We could not complete your request to change booking {{bookingReference}}; your booking stays as it was. {{reviewNote}}' },
      ur: { title: 'بکنگ میں تبدیلی ممکن نہیں', body: 'بکنگ {{bookingReference}} میں تبدیلی کی درخواست مکمل نہیں ہو سکی، آپ کی بکنگ پہلے جیسی ہے۔ {{reviewNote}}' },
    },
  },
  BOOKING_CANCELLED: {
    audience: 'PASSENGER',
    group: 'الإلغاء والاسترداد',
    label: 'إلغاء الحجز',
    trigger: 'عند قبول طلب الإلغاء أو إلغاء الحجز من لوحة التحكم',
    title: 'تم إلغاء حجزك',
    body: 'تم إلغاء الحجز {{bookingReference}}. المبلغ المسترد إلى محفظتك: {{refundAmount}}. {{reviewNote}}',
    variables: [...BOOKING, 'refundAmount', 'reviewNote'],
    translations: {
      en: { title: 'Your booking has been cancelled', body: 'Booking {{bookingReference}} has been cancelled. Amount refunded to your wallet: {{refundAmount}}. {{reviewNote}}' },
      ur: { title: 'آپ کی بکنگ منسوخ کر دی گئی', body: 'بکنگ {{bookingReference}} منسوخ کر دی گئی ہے۔ آپ کے والٹ میں واپس کی گئی رقم: {{refundAmount}}۔ {{reviewNote}}' },
    },
  },
  BOOKING_CANCELLED_REFUND_PENDING: {
    audience: 'PASSENGER',
    group: 'الإلغاء والاسترداد',
    label: 'إلغاء الحجز مع استرداد لوسيلة الدفع',
    trigger: 'عند قبول طلب الإلغاء مع إعادة المبلغ إلى وسيلة الدفع الأصلية',
    title: 'تم إلغاء حجزك',
    body: 'تم إلغاء الحجز {{bookingReference}}. سيُعاد {{amount}} إلى وسيلة الدفع الأصلية وسنبلغك فور إتمامه، والمضاف إلى محفظتك الآن: {{refundAmount}}. {{reviewNote}}',
    variables: [...BOOKING, 'amount', 'refundAmount', 'reviewNote'],
    translations: {
      en: { title: 'Your booking has been cancelled', body: 'Booking {{bookingReference}} has been cancelled. {{amount}} will be returned to your original payment method and we will let you know once it is done. Added to your wallet now: {{refundAmount}}. {{reviewNote}}' },
      ur: { title: 'آپ کی بکنگ منسوخ کر دی گئی', body: 'بکنگ {{bookingReference}} منسوخ کر دی گئی ہے۔ {{amount}} آپ کے اصل ادائیگی کے طریقے پر واپس کیے جائیں گے اور مکمل ہوتے ہی ہم آپ کو اطلاع دیں گے۔ ابھی آپ کے والٹ میں شامل رقم: {{refundAmount}}۔ {{reviewNote}}' },
    },
  },
  TICKET_CANCELLED: {
    audience: 'PASSENGER',
    group: 'الإلغاء والاسترداد',
    label: 'إلغاء تذكرة راكب',
    trigger: 'عند إلغاء تذكرة راكب واحد من الحجز من لوحة التحكم، وبقية تذاكر الحجز سارية',
    title: 'تم إلغاء تذكرة',
    body: 'تم إلغاء تذكرة {{passengerName}} في الحجز {{bookingReference}}، وبقية التذاكر سارية. المسترد إلى محفظتك: {{refundAmount}}، وإلى وسيلة الدفع الأصلية: {{amount}}. {{reviewNote}}',
    variables: [...BOOKING, 'passengerName', 'refundAmount', 'amount', 'reviewNote'],
    translations: {
      en: { title: 'A ticket has been cancelled', body: "{{passengerName}}'s ticket on booking {{bookingReference}} has been cancelled; the other tickets stay valid. Refunded to your wallet: {{refundAmount}}, to your original payment method: {{amount}}. {{reviewNote}}" },
      ur: { title: 'ایک ٹکٹ منسوخ کر دیا گیا', body: 'بکنگ {{bookingReference}} میں {{passengerName}} کا ٹکٹ منسوخ کر دیا گیا ہے، باقی ٹکٹ برقرار ہیں۔ والٹ میں واپس: {{refundAmount}}، اصل ادائیگی کے طریقے پر: {{amount}}۔ {{reviewNote}}' },
    },
  },
  REFUND_COMPLETED: {
    audience: 'PASSENGER',
    group: 'الإلغاء والاسترداد',
    label: 'إتمام الاسترداد',
    trigger: 'عند تأكيد تنفيذ الاسترداد إلى وسيلة الدفع أو تحويله إلى المحفظة',
    title: 'تم رد المبلغ',
    body: 'تم رد {{amount}} عن الحجز {{bookingReference}} إلى {{refundMethod}}.',
    variables: [...BOOKING, 'amount', 'refundMethod'],
    translations: {
      en: { title: 'Your refund is complete', body: '{{amount}} for booking {{bookingReference}} has been refunded to {{refundMethod}}.' },
      ur: { title: 'رقم واپس کر دی گئی', body: 'بکنگ {{bookingReference}} کے {{amount}} آپ کو {{refundMethod}} پر واپس کر دیے گئے ہیں۔' },
    },
  },
  STAY_CONFIRMED: {
    audience: 'PASSENGER',
    group: 'السكن',
    label: 'تأكيد حجز السكن',
    trigger: 'عند إتمام العميل حجز سكن فقط من التطبيق',
    title: 'تم تأكيد حجز السكن',
    body: 'حجزك {{bookingReference}} في {{hotelName}} مؤكد: الدخول {{checkInDate}} لمدة {{nights}} ليلة، الإجمالي {{totalPrice}}.',
    variables: ['userName', 'bookingReference', 'hotelName', 'checkInDate', 'nights', 'totalPrice'],
    translations: {
      en: { title: 'Your stay is confirmed', body: 'Your booking {{bookingReference}} at {{hotelName}} is confirmed: check-in {{checkInDate}} for {{nights}} nights, total {{totalPrice}}.' },
      ur: { title: 'آپ کی رہائش کی بکنگ کنفرم ہو گئی', body: '{{hotelName}} میں آپ کی بکنگ {{bookingReference}} کنفرم ہے: چیک اِن {{checkInDate}}، {{nights}} راتیں، کل {{totalPrice}}۔' },
    },
  },
  STAY_CANCELLED: {
    audience: 'PASSENGER',
    group: 'السكن',
    label: 'إلغاء حجز السكن',
    trigger: 'عند قبول طلب إلغاء حجز سكن أو إلغائه من لوحة التحكم',
    title: 'تم إلغاء حجز السكن',
    body: 'تم إلغاء حجز السكن {{bookingReference}} في {{hotelName}}. المبلغ المسترد إلى محفظتك: {{refundAmount}}. {{reviewNote}}',
    variables: ['userName', 'bookingReference', 'hotelName', 'checkInDate', 'refundAmount', 'reviewNote'],
    translations: {
      en: { title: 'Your stay has been cancelled', body: 'Stay booking {{bookingReference}} at {{hotelName}} has been cancelled. Amount refunded to your wallet: {{refundAmount}}. {{reviewNote}}' },
      ur: { title: 'رہائش کی بکنگ منسوخ کر دی گئی', body: '{{hotelName}} میں رہائش کی بکنگ {{bookingReference}} منسوخ کر دی گئی ہے۔ آپ کے والٹ میں واپس کی گئی رقم: {{refundAmount}}۔ {{reviewNote}}' },
    },
  },
  STAY_CANCEL_REJECTED: {
    audience: 'PASSENGER',
    group: 'السكن',
    label: 'رفض طلب إلغاء السكن',
    trigger: 'عند رفض الموظف طلب إلغاء حجز سكن',
    title: 'تعذر قبول طلب إلغاء السكن',
    body: 'تعذر قبول طلب إلغاء حجز السكن {{bookingReference}} في {{hotelName}}، وحجزك ما زال مؤكدًا. {{reviewNote}}',
    variables: ['userName', 'bookingReference', 'hotelName', 'checkInDate', 'reviewNote'],
    translations: {
      en: { title: 'Stay cancellation request not accepted', body: 'We could not accept your request to cancel stay booking {{bookingReference}} at {{hotelName}}, and your booking is still confirmed. {{reviewNote}}' },
      ur: { title: 'رہائش کی منسوخی کی درخواست قبول نہیں ہو سکی', body: '{{hotelName}} میں رہائش کی بکنگ {{bookingReference}} کی منسوخی کی درخواست قبول نہیں ہو سکی، اور آپ کی بکنگ بدستور کنفرم ہے۔ {{reviewNote}}' },
    },
  },
  TRIP_CANCELLED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'إلغاء الرحلة',
    trigger: 'عند إلغاء الإدارة لرحلة عليها حجوزات',
    title: 'أُلغيت رحلتك',
    body: 'نعتذر، أُلغيت رحلة {{origin}} ← {{destination}} يوم {{departureDate}}. المبلغ المسترد إلى محفظتك عن الحجز {{bookingReference}}: {{refundAmount}}.',
    variables: [...BOOKING, 'refundAmount'],
    translations: {
      en: { title: 'Your trip has been cancelled', body: 'We are sorry, the trip {{origin}} → {{destination}} on {{departureDate}} has been cancelled. Amount refunded to your wallet for booking {{bookingReference}}: {{refundAmount}}.' },
      ur: { title: 'آپ کا سفر منسوخ ہو گیا', body: 'معذرت، {{departureDate}} کو {{origin}} ← {{destination}} کا سفر منسوخ کر دیا گیا ہے۔ بکنگ {{bookingReference}} کی آپ کے والٹ میں واپس کی گئی رقم: {{refundAmount}}۔' },
    },
  },
  RETURN_RIDE_CANCELLED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'إلغاء طريق العودة',
    trigger: 'عند إلغاء الإدارة لرحلة عكسية عليها ركاب ذهاب وعودة',
    title: 'أُلغي طريق عودتك',
    body: 'نعتذر، أُلغيت رحلة العودة {{origin}} ← {{destination}} يوم {{departureDate}}. ستتواصل معك الإدارة بخصوص الحجز {{bookingReference}}.',
    variables: BOOKING,
    translations: {
      en: { title: 'Your return trip has been cancelled', body: 'We are sorry, the return trip {{origin}} → {{destination}} on {{departureDate}} has been cancelled. Our team will contact you about booking {{bookingReference}}.' },
      ur: { title: 'آپ کا واپسی کا سفر منسوخ ہو گیا', body: 'معذرت، {{departureDate}} کو {{origin}} ← {{destination}} کا واپسی کا سفر منسوخ کر دیا گیا ہے۔ بکنگ {{bookingReference}} کے بارے میں انتظامیہ آپ سے رابطہ کرے گی۔' },
    },
  },
  TRIP_TIME_CHANGED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'تغيير موعد الرحلة',
    trigger: 'عند تعديل موعد انطلاق رحلة منشورة',
    title: 'تغير موعد رحلتك',
    body: 'تغير موعد انطلاق رحلة {{origin}} ← {{destination}} من {{oldDepartureTime}} إلى {{departureTime}} يوم {{departureDate}}.',
    variables: [...BOOKING, 'oldDepartureDate', 'oldDepartureTime'],
    translations: {
      en: { title: 'Your trip time has changed', body: 'The departure time of the trip {{origin}} → {{destination}} on {{departureDate}} has changed from {{oldDepartureTime}} to {{departureTime}}.' },
      ur: { title: 'آپ کے سفر کا وقت تبدیل ہو گیا', body: '{{departureDate}} کو {{origin}} ← {{destination}} کے سفر کی روانگی کا وقت {{oldDepartureTime}} سے بدل کر {{departureTime}} ہو گیا ہے۔' },
    },
  },
  CREW_NOTICE: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'رسالة طاقم الرحلة',
    trigger: 'عند إرسال المشرف إشعارًا لركاب رحلته',
    title: 'رسالة من طاقم الرحلة',
    body: '{{message}}',
    variables: [...BOOKING, 'message'],
    translations: {
      en: { title: 'Message from your trip crew', body: '{{message}}' },
      ur: { title: 'سفر کے عملے کا پیغام', body: '{{message}}' },
    },
  },
  CHAT_STAFF_REPLY: {
    audience: 'PASSENGER',
    group: 'المحادثات',
    label: 'رد من خدمة العملاء',
    trigger: 'عند رد الموظف على محادثة العميل (لا تظهر نافذتها وهو داخل المحادثة، وتُعلَّم مقروءة حين يقرأ الرد)',
    title: 'رد جديد من خدمة العملاء',
    body: '{{message}}',
    variables: ['userName', 'message'],
    translations: {
      en: { title: 'New reply from customer service', body: '{{message}}' },
      ur: { title: 'کسٹمر سروس کی طرف سے نیا جواب', body: '{{message}}' },
    },
  },
  // No trip code here on purpose: it is an internal reference customers are not shown.
  TRIP_CHAT_CREW_MESSAGE: {
    audience: 'PASSENGER',
    group: 'المحادثات',
    label: 'رسالة من مشرف الرحلة',
    trigger: 'عند رد مشرف الرحلة على محادثة العميل وهو خارج شاشة المحادثة',
    title: 'رسالة من مشرف رحلتك',
    body: '{{senderName}}: {{message}}',
    variables: ['userName', 'origin', 'destination', 'departureDate', 'departureTime', 'senderName', 'message'],
    translations: {
      en: { title: 'Message from your trip supervisor', body: '{{senderName}}: {{message}}' },
      ur: { title: 'آپ کے سفر کے نگران کا پیغام', body: '{{senderName}}: {{message}}' },
    },
  },
  TRIP_CHAT_PASSENGER_MESSAGE: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'رسالة من راكب',
    trigger: 'عند كتابة راكب لمشرف رحلته، مرة واحدة حتى يقرأ المشرف المحادثة',
    title: 'رسالة جديدة من راكب',
    body: 'كتب {{customerName}} في محادثة رحلة {{tripCode}}: {{message}}',
    variables: [...TRIP, 'customerName', 'message'],
    translations: {
      en: { title: 'New message from a passenger', body: '{{customerName}} wrote in the chat of trip {{tripCode}}: {{message}}' },
      ur: { title: 'مسافر کا نیا پیغام', body: '{{customerName}} نے سفر {{tripCode}} کی گفتگو میں لکھا: {{message}}' },
    },
  },
  WALLET_CREDITED: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'إضافة رصيد للمحفظة',
    trigger: 'عند إضافة رصيد من لوحة التحكم',
    title: 'أضيف رصيد إلى محفظتك',
    body: 'أضيف {{amount}} إلى محفظتك. رصيدك الحالي {{walletBalance}}.',
    variables: ['userName', 'amount', 'walletBalance'],
    translations: {
      en: { title: 'Credit added to your wallet', body: '{{amount}} has been added to your wallet. Your current balance is {{walletBalance}}.' },
      ur: { title: 'آپ کے والٹ میں رقم شامل', body: 'آپ کے والٹ میں {{amount}} شامل کر دیے گئے ہیں۔ آپ کا موجودہ بیلنس {{walletBalance}} ہے۔' },
    },
  },
  WALLET_DEBITED: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'خصم من المحفظة',
    trigger: 'عند خصم رصيد أو تصفير المحفظة من لوحة التحكم',
    title: 'خصم من محفظتك',
    body: 'خُصم {{amount}} من محفظتك. رصيدك الحالي {{walletBalance}}.',
    variables: ['userName', 'amount', 'walletBalance'],
    translations: {
      en: { title: 'Deduction from your wallet', body: '{{amount}} has been deducted from your wallet. Your current balance is {{walletBalance}}.' },
      ur: { title: 'آپ کے والٹ سے کٹوتی', body: 'آپ کے والٹ سے {{amount}} کاٹ لیے گئے ہیں۔ آپ کا موجودہ بیلنس {{walletBalance}} ہے۔' },
    },
  },
  POINTS_EARNED: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'كسب نقاط حجز',
    trigger: 'عند اكتمال دفع الحجز وإضافة نقاطه',
    title: 'حصلت على نقاط جديدة',
    body: 'حصلت على {{points}} نقطة عن الحجز {{bookingReference}}. رصيدك الحالي {{pointsBalance}} نقطة.',
    variables: [...BOOKING, 'points', 'pointsBalance'],
    translations: {
      en: { title: 'You earned new points', body: 'You earned {{points}} points for booking {{bookingReference}}. Your current balance is {{pointsBalance}} points.' },
      ur: { title: 'آپ کو نئے پوائنٹس ملے', body: 'بکنگ {{bookingReference}} پر آپ کو {{points}} پوائنٹس ملے ہیں۔ آپ کا موجودہ بیلنس {{pointsBalance}} پوائنٹس ہے۔' },
    },
  },
  POINTS_BONUS: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'مكافأة نقاط',
    trigger: 'عند منح مكافأة التحدي أو دعوة صديق',
    title: 'حصلت على مكافأة نقاط',
    body: '{{bonusName}}: أضيفت {{points}} نقطة. رصيدك الحالي {{pointsBalance}} نقطة.',
    variables: ['userName', 'bonusName', 'points', 'pointsBalance'],
    translations: {
      en: { title: 'You received bonus points', body: '{{bonusName}}: {{points}} points added. Your current balance is {{pointsBalance}} points.' },
      ur: { title: 'آپ کو بونس پوائنٹس ملے', body: '{{bonusName}}: {{points}} پوائنٹس شامل کر دیے گئے۔ آپ کا موجودہ بیلنس {{pointsBalance}} پوائنٹس ہے۔' },
    },
  },
  POINTS_ADJUSTED: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'تعديل النقاط يدويًا',
    trigger: 'عند تعديل نقاط العميل من لوحة التحكم',
    title: 'تم تعديل نقاطك',
    body: 'تم تعديل رصيد نقاطك بمقدار {{pointsChange}}. رصيدك الحالي {{pointsBalance}} نقطة.',
    variables: ['userName', 'pointsChange', 'pointsBalance'],
    translations: {
      en: { title: 'Your points have been adjusted', body: 'Your points balance has been adjusted by {{pointsChange}}. Your current balance is {{pointsBalance}} points.' },
      ur: { title: 'آپ کے پوائنٹس میں ترمیم', body: 'آپ کے پوائنٹس کے بیلنس میں {{pointsChange}} کی ترمیم کی گئی ہے۔ آپ کا موجودہ بیلنس {{pointsBalance}} پوائنٹس ہے۔' },
    },
  },
  POINTS_EXPIRED: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'انتهاء صلاحية النقاط',
    trigger: 'عند انتهاء صلاحية النقاط بسبب عدم النشاط',
    title: 'انتهت صلاحية نقاطك',
    body: 'انتهت صلاحية {{points}} نقطة من رصيدك بسبب عدم النشاط.',
    variables: ['userName', 'points'],
    translations: {
      en: { title: 'Your points have expired', body: '{{points}} points in your balance have expired due to inactivity.' },
      ur: { title: 'آپ کے پوائنٹس کی میعاد ختم', body: 'غیر فعال رہنے کی وجہ سے آپ کے بیلنس کے {{points}} پوائنٹس کی میعاد ختم ہو گئی ہے۔' },
    },
  },
  VOUCHER_REDEEMED: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'استبدال قسيمة',
    trigger: 'عند استبدال العميل نقاطه بقسيمة',
    title: 'قسيمتك جاهزة',
    body: 'استبدلت {{points}} نقطة بـ{{voucherName}} بقيمة {{voucherValue}}. رمز القسيمة: {{voucherCode}}.',
    variables: ['userName', 'points', 'voucherName', 'voucherValue', 'voucherCode'],
    translations: {
      en: { title: 'Your voucher is ready', body: 'You redeemed {{points}} points for {{voucherName}} worth {{voucherValue}}. Voucher code: {{voucherCode}}.' },
      ur: { title: 'آپ کا واؤچر تیار ہے', body: 'آپ نے {{points}} پوائنٹس کے بدلے {{voucherValue}} مالیت کا {{voucherName}} حاصل کیا ہے۔ واؤچر کوڈ: {{voucherCode}}۔' },
    },
  },
  REFERRAL_COUPON: {
    audience: 'PASSENGER',
    group: 'المحفظة والنقاط',
    label: 'كوبون دعوة صديق',
    trigger: 'عند إدخال العميل الجديد رمز الدعوة، وللداعي بعد أول رحلة مكتملة لصديقه',
    title: 'حصلت على كوبون خصم',
    body: '{{bonusName}}: كوبون خصم بقيمة {{voucherValue}}. رمز الكوبون: {{voucherCode}}، أدخله عند الدفع.',
    variables: ['userName', 'bonusName', 'voucherValue', 'voucherCode'],
    translations: {
      en: { title: 'You got a discount coupon', body: '{{bonusName}}: a discount coupon worth {{voucherValue}}. Coupon code: {{voucherCode}}. Enter it at checkout.' },
      ur: { title: 'آپ کو ڈسکاؤنٹ کوپن ملا', body: '{{bonusName}}: {{voucherValue}} مالیت کا ڈسکاؤنٹ کوپن۔ کوپن کوڈ: {{voucherCode}}، ادائیگی کے وقت درج کریں۔' },
    },
  },
  REVERSE_TRIP_READY: {
    audience: 'STAFF',
    group: 'الرحلات',
    label: 'رحلة عكسية جاهزة للفتح',
    trigger: 'عند وصول إشغال الرحلة إلى نسبة التنبيه وعكسيتها لم تُفتح بعد',
    title: 'رحلة عكسية جاهزة للفتح',
    body: 'وصلت رحلة {{tripCode}} ({{origin}} ← {{destination}}) إلى نسبة التنبيه ورحلتها العكسية لم تُفتح بعد، ويمكن فتحها من شاشة الرحلات العكسية.',
    variables: TRIP,
    translations: {
      en: { title: 'Return trip ready to open', body: 'Trip {{tripCode}} ({{origin}} → {{destination}}) has reached its reminder occupancy and its return trip is not open yet. You can open it from the return trips screen.' },
      ur: { title: 'واپسی کا سفر کھولنے کے لیے تیار', body: 'سفر {{tripCode}} ({{origin}} ← {{destination}}) واپسی کا سفر کھولنے کی مطلوبہ شرح تک پہنچ گیا ہے، اسے واپسی کے سفروں کی اسکرین سے کھولا جا سکتا ہے۔' },
    },
  },
  CREW_TRIP_ASSIGNED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'إسناد رحلة',
    trigger: 'عند إسناد سائق أو مشرف إلى رحلة منشورة',
    title: 'أُسندت إليك رحلة',
    body: 'أُسندت إليك رحلة {{tripCode}} من {{origin}} إلى {{destination}} يوم {{departureDate}} الساعة {{departureTime}}.',
    variables: TRIP,
    translations: {
      en: { title: 'A trip has been assigned to you', body: 'Trip {{tripCode}} from {{origin}} to {{destination}} on {{departureDate}} at {{departureTime}} has been assigned to you.' },
      ur: { title: 'آپ کو ایک سفر سونپا گیا ہے', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، بتاریخ {{departureDate}} بوقت {{departureTime}}، آپ کو سونپا گیا ہے۔' },
    },
  },
  CREW_TRIP_UNASSIGNED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'إلغاء إسناد رحلة',
    trigger: 'عند إزالة سائق أو مشرف من رحلة منشورة',
    title: 'أُلغي إسناد رحلة',
    body: 'لم تعد رحلة {{tripCode}} من {{origin}} إلى {{destination}} مسندة إليك.',
    variables: TRIP,
    translations: {
      en: { title: 'Trip assignment removed', body: 'Trip {{tripCode}} from {{origin}} to {{destination}} is no longer assigned to you.' },
      ur: { title: 'سفر کی ذمہ داری واپس لے لی گئی', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، اب آپ کے ذمے نہیں ہے۔' },
    },
  },
  CREW_TRIP_TIME_CHANGED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'تغيير موعد رحلة مسندة',
    trigger: 'عند تعديل موعد انطلاق رحلة منشورة',
    title: 'تغير موعد رحلتك',
    body: 'تغير موعد رحلة {{tripCode}} من {{oldDepartureTime}} إلى {{departureTime}} يوم {{departureDate}}.',
    variables: [...TRIP, 'oldDepartureDate', 'oldDepartureTime'],
    translations: {
      en: { title: 'Your trip time has changed', body: 'Trip {{tripCode}} on {{departureDate}} has been moved from {{oldDepartureTime}} to {{departureTime}}.' },
      ur: { title: 'آپ کے سفر کا وقت تبدیل ہو گیا', body: '{{departureDate}} کو سفر {{tripCode}} کا وقت {{oldDepartureTime}} سے بدل کر {{departureTime}} ہو گیا ہے۔' },
    },
  },
  CREW_TRIP_CANCELLED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'إلغاء رحلة مسندة',
    trigger: 'عند إلغاء رحلة منشورة',
    title: 'أُلغيت رحلة مسندة إليك',
    body: 'أُلغيت رحلة {{tripCode}} من {{origin}} إلى {{destination}} يوم {{departureDate}}.',
    variables: TRIP,
    translations: {
      en: { title: 'Your assigned trip has been cancelled', body: 'Trip {{tripCode}} from {{origin}} to {{destination}} on {{departureDate}} has been cancelled.' },
      ur: { title: 'آپ کو سونپا گیا سفر منسوخ ہو گیا', body: '{{departureDate}} کو سفر {{tripCode}}، {{origin}} سے {{destination}}، منسوخ کر دیا گیا ہے۔' },
    },
  },
  CREW_TRIP_OPENED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'فتح الرحلة للطاقم',
    trigger: 'عند حلول وقت فتح الرحلة المحدد عند إنشائها',
    title: 'فُتحت رحلتك',
    body: 'فُتحت رحلة {{tripCode}} من {{origin}} إلى {{destination}}، وتنطلق يوم {{departureDate}} الساعة {{departureTime}}. يفتح الصعود الساعة {{boardingOpensTime}}.',
    variables: [...TRIP, 'boardingOpensTime', 'boardingClosesTime'],
    translations: {
      en: { title: 'Your trip is open', body: 'Trip {{tripCode}} from {{origin}} to {{destination}} is now open and departs on {{departureDate}} at {{departureTime}}. Boarding opens at {{boardingOpensTime}}.' },
      ur: { title: 'آپ کا سفر کھل گیا', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، کھل گیا ہے اور {{departureDate}} کو {{departureTime}} بجے روانہ ہوگا۔ سواری {{boardingOpensTime}} بجے شروع ہوگی۔' },
    },
  },
  CREW_MANIFEST_SENT: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'إرسال كشف الركاب للطاقم',
    trigger: 'عند إرسال المكتب كشف الركاب إلى سائق الرحلة ومشرفها',
    title: 'كشف ركاب رحلة {{tripCode}}',
    body: 'أرسل {{senderName}} كشف ركاب رحلة {{tripCode}} من {{origin}} إلى {{destination}} يوم {{departureDate}} ({{passengerCount}} راكب). افتح الرحلة لعرضه.',
    variables: [...TRIP, 'senderName', 'passengerCount'],
    translations: {
      en: { title: 'Passenger list for trip {{tripCode}}', body: '{{senderName}} sent the passenger list of trip {{tripCode}} from {{origin}} to {{destination}} on {{departureDate}} ({{passengerCount}} passengers). Open the trip to view it.' },
      ur: { title: 'سفر {{tripCode}} کی مسافروں کی فہرست', body: '{{senderName}} نے سفر {{tripCode}}، {{origin}} سے {{destination}}، بتاریخ {{departureDate}} کی مسافروں کی فہرست بھیجی ({{passengerCount}} مسافر)۔ دیکھنے کے لیے سفر کھولیں۔' },
    },
  },
  CREW_BOARDING_OPENED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'فتح الصعود',
    trigger: 'عند حلول وقت فتح الصعود المحدد عند إنشاء الرحلة',
    title: 'فُتح الصعود',
    body: 'يمكنك الآن مسح تذاكر رحلة {{tripCode}}. يُغلق الصعود الساعة {{boardingClosesTime}}.',
    variables: [...TRIP, 'boardingOpensTime', 'boardingClosesTime'],
    translations: {
      en: { title: 'Boarding is open', body: 'You can now scan tickets for trip {{tripCode}}. Boarding closes at {{boardingClosesTime}}.' },
      ur: { title: 'سواری شروع ہو گئی', body: 'اب آپ سفر {{tripCode}} کے ٹکٹ اسکین کر سکتے ہیں۔ سواری {{boardingClosesTime}} بجے بند ہوگی۔' },
    },
  },
  CREW_BOARDING_CLOSED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'إغلاق الصعود',
    trigger: 'عند حلول وقت إغلاق الصعود المحدد عند إنشاء الرحلة',
    title: 'أُغلق الصعود',
    body: 'أُغلق الصعود في رحلة {{tripCode}} من {{origin}} إلى {{destination}}.',
    variables: [...TRIP, 'boardingOpensTime', 'boardingClosesTime'],
    translations: {
      en: { title: 'Boarding is closed', body: 'Boarding has closed for trip {{tripCode}} from {{origin}} to {{destination}}.' },
      ur: { title: 'سواری بند ہو گئی', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، کی سواری بند ہو گئی ہے۔' },
    },
  },
  OFFICE_TRIP_NOTICE: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'رسالة غرفة التحكم لركاب الرحلة',
    trigger: 'عند إرسال إشعار من لوحة التشغيل لركاب رحلة (كلهم أو من صعد أو من لم يصعد)',
    title: 'رسالة بخصوص رحلتك {{tripCode}}',
    body: '{{message}}',
    variables: [...BOOKING, 'message'],
    requires: ['message'],
    expiresMinutes: 6 * 60,
    translations: {
      en: { title: 'A message about your trip {{tripCode}}', body: '{{message}}' },
      ur: { title: 'آپ کے سفر {{tripCode}} کے بارے میں پیغام', body: '{{message}}' },
    },
  },
  OFFICE_CREW_NOTICE: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'أمر أو رسالة من غرفة التحكم للطاقم',
    trigger: 'عند إرسال أمر (استراحة، نقطة توقف جديدة، طوارئ) أو رسالة من لوحة التشغيل لسائق الرحلة ومشرفها',
    title: 'غرفة التحكم · رحلة {{tripCode}}',
    body: '{{message}}',
    variables: [...TRIP, 'senderName', 'message'],
    requires: ['message'],
    expiresMinutes: 6 * 60,
    translations: {
      en: { title: 'Operations room · trip {{tripCode}}', body: '{{message}}' },
      ur: { title: 'کنٹرول روم · سفر {{tripCode}}', body: '{{message}}' },
    },
  },
  CREW_PASSENGERS_NOTIFIED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'إشعار زميل للركاب',
    trigger: 'عند إرسال أحد مشرفي الرحلة إشعارًا لركابها (لبقية الطاقم)',
    title: 'أُرسل إشعار لركاب رحلتك',
    body: 'أرسل {{senderName}} لركاب رحلة {{tripCode}}: {{message}}',
    variables: [...TRIP, 'senderName', 'message'],
    translations: {
      en: { title: 'A notice was sent to your trip passengers', body: '{{senderName}} sent to the passengers of trip {{tripCode}}: {{message}}' },
      ur: { title: 'آپ کے سفر کے مسافروں کو اطلاع بھیجی گئی', body: '{{senderName}} نے سفر {{tripCode}} کے مسافروں کو بھیجا: {{message}}' },
    },
  },
  STAFF_LEAVE_REQUESTED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'طلب إجازة',
    trigger: 'عند تقديم موظف طلب إجازة (لمن يملك البت في الإجازات)',
    title: 'طلب إجازة من {{employeeName}}',
    body: 'طلب {{employeeName}} {{leaveType}} {{leavePeriod}} ({{leaveDays}} يوم).',
    variables: ['userName', 'employeeName', 'leaveType', 'leavePeriod', 'leaveDays'],
    translations: {
      en: { title: 'Leave request from {{employeeName}}', body: '{{employeeName}} requested {{leaveType}} {{leavePeriod}} ({{leaveDays}} days).' },
      ur: { title: '{{employeeName}} کی چھٹی کی درخواست', body: '{{employeeName}} نے {{leaveType}} کی درخواست دی ہے، {{leavePeriod}} ({{leaveDays}} دن)۔' },
    },
  },
  MARKETER_CHAT_MESSAGE: {
    audience: 'STAFF',
    group: 'المسوّقون',
    label: 'رسالة من الفرع للمسوّق',
    trigger: 'عند رد الفرع المتابع على المسوّق في «تواصل» بتطبيق الفريق',
    title: 'رسالة من {{branchName}}',
    body: '{{senderName}}: {{message}}',
    variables: ['userName', 'branchName', 'senderName', 'message'],
    translations: {
      en: { title: 'Message from {{branchName}}', body: '{{senderName}}: {{message}}' },
      ur: { title: '{{branchName}} کی طرف سے پیغام', body: '{{senderName}}: {{message}}' },
    },
  },
  MARKETER_CHAT_FROM_MARKETER: {
    audience: 'STAFF',
    group: 'المسوّقون',
    label: 'رسالة من مسوّق للفرع',
    trigger: 'عند كتابة مسوّق يتابعه الفرع رسالة في «تواصل»',
    title: 'رسالة من المسوّق {{marketerName}}',
    body: '{{message}}',
    variables: ['userName', 'marketerName', 'message', 'branchName'],
    translations: {
      en: { title: 'Message from marketer {{marketerName}}', body: '{{message}}' },
      ur: { title: 'مارکیٹر {{marketerName}} کا پیغام', body: '{{message}}' },
    },
  },
  MARKETER_HOLD_OFFERED: {
    audience: 'STAFF',
    group: 'المسوّقون',
    label: 'حجز مؤقت جهّزه الفرع للمسوّق',
    trigger: 'عند تثبيت الفرع المتابع مقاعد باسم المسوّق',
    title: 'ثُبّتت لك {{passengerCount}} مقاعد',
    body: '{{origin}} ← {{destination}} · {{departureDate}} {{departureTime}}. أكمل الحجز خلال {{minutes}} دقيقة.',
    variables: ['userName', 'passengerCount', 'origin', 'destination', 'departureDate', 'departureTime', 'minutes', 'branchName'],
    translations: {
      en: { title: '{{passengerCount}} seats held for you', body: '{{origin}} → {{destination}} · {{departureDate}} {{departureTime}}. Complete the booking within {{minutes}} minutes.' },
      ur: { title: 'آپ کے لیے {{passengerCount}} نشستیں روکی گئیں', body: '{{origin}} ← {{destination}} · {{departureDate}} {{departureTime}}۔ {{minutes}} منٹ میں بکنگ مکمل کریں۔' },
    },
  },
  MARKETER_WITHDRAWAL_REQUESTED: {
    audience: 'STAFF',
    group: 'المسوّقون',
    label: 'طلب سحب عمولة من مسوّق',
    trigger: 'عند طلب مسوّق صرف عمولته المستحقة من تطبيق الفريق',
    title: 'طلب سحب عمولة {{amount}}',
    body: 'طلب المسوّق {{marketerName}} سحب {{amount}} بتحويل بنكي.',
    variables: ['userName', 'marketerName', 'amount'],
    translations: {
      en: { title: 'Commission withdrawal request {{amount}}', body: 'Marketer {{marketerName}} asked to withdraw {{amount}} by bank transfer.' },
      ur: { title: 'کمیشن نکلوانے کی درخواست {{amount}}', body: 'مارکیٹر {{marketerName}} نے بینک ٹرانسفر سے {{amount}} نکلوانے کی درخواست کی۔' },
    },
  },
  MARKETER_WITHDRAWAL_PAID: {
    audience: 'STAFF',
    group: 'المسوّقون',
    label: 'صرف طلب سحب المسوّق',
    trigger: 'عند صرف المحاسب طلب سحب المسوّق',
    title: 'تم تحويل {{amount}}',
    body: 'حُوّلت عمولتك {{amount}} على الآيبان المسجّل.',
    variables: ['userName', 'amount'],
    translations: {
      en: { title: '{{amount}} transferred', body: 'Your commission of {{amount}} was transferred to your registered IBAN.' },
      ur: { title: '{{amount}} منتقل کر دیے گئے', body: 'آپ کا کمیشن {{amount}} آپ کے رجسٹرڈ آئی بی اے این پر منتقل کر دیا گیا۔' },
    },
  },
  MARKETER_WITHDRAWAL_REJECTED: {
    audience: 'STAFF',
    group: 'المسوّقون',
    label: 'رفض طلب سحب المسوّق',
    trigger: 'عند رفض المحاسب طلب سحب المسوّق',
    title: 'لم يُعتمد طلب السحب',
    body: 'طلب سحب {{amount}} لم يُعتمد. السبب: {{rejectReason}}.',
    variables: ['userName', 'amount', 'rejectReason'],
    translations: {
      en: { title: 'Withdrawal not approved', body: 'Your withdrawal of {{amount}} was not approved. Reason: {{rejectReason}}.' },
      ur: { title: 'نکلوانے کی درخواست منظور نہیں ہوئی', body: '{{amount}} کی درخواست منظور نہیں ہوئی۔ وجہ: {{rejectReason}}۔' },
    },
  },
  LEAVE_APPROVED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'الموافقة على إجازة',
    trigger: 'عند الموافقة على إجازة الموظف أو تسجيلها له (للموظف نفسه)',
    title: 'تمت الموافقة على إجازتك',
    body: 'تمت الموافقة على {{leaveType}} {{leavePeriod}} ({{leaveDays}} يوم). {{decisionNote}}',
    variables: ['userName', 'leaveType', 'leavePeriod', 'leaveDays', 'decisionNote'],
    translations: {
      en: { title: 'Your leave has been approved', body: 'Your {{leaveType}} {{leavePeriod}} ({{leaveDays}} days) has been approved. {{decisionNote}}' },
      ur: { title: 'آپ کی چھٹی منظور ہو گئی', body: 'آپ کی {{leaveType}}، {{leavePeriod}} ({{leaveDays}} دن)، منظور ہو گئی ہے۔ {{decisionNote}}' },
    },
  },
  LEAVE_REJECTED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'رفض إجازة',
    trigger: 'عند رفض طلب إجازة الموظف (للموظف نفسه)',
    title: 'لم تتم الموافقة على إجازتك',
    body: 'لم تتم الموافقة على {{leaveType}} {{leavePeriod}}. {{decisionNote}}',
    variables: ['userName', 'leaveType', 'leavePeriod', 'decisionNote'],
    translations: {
      en: { title: 'Your leave was not approved', body: 'Your {{leaveType}} {{leavePeriod}} was not approved. {{decisionNote}}' },
      ur: { title: 'آپ کی چھٹی منظور نہیں ہوئی', body: 'آپ کی {{leaveType}}، {{leavePeriod}}، منظور نہیں ہوئی۔ {{decisionNote}}' },
    },
  },
  LEAVE_CHANGED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'إلغاء إجازة أو قطعها',
    trigger: 'عند إلغاء إجازة معتمدة أو قطعها بالعودة المبكرة (للموظف نفسه)',
    title: 'تغيّرت إجازتك',
    body: 'أصبحت {{leaveType}} الخاصة بك: {{leavePeriod}}. {{decisionNote}}',
    variables: ['userName', 'leaveType', 'leavePeriod', 'decisionNote'],
    translations: {
      en: { title: 'Your leave has changed', body: 'Your {{leaveType}} is now: {{leavePeriod}}. {{decisionNote}}' },
      ur: { title: 'آپ کی چھٹی میں تبدیلی', body: 'آپ کی {{leaveType}} اب یہ ہے: {{leavePeriod}}۔ {{decisionNote}}' },
    },
  },
  STAFF_ADVANCE_REQUESTED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'طلب سلفة',
    trigger: 'عند تقديم موظف طلب سلفة (لمن يملك البت في السلف)',
    title: 'طلب سلفة من {{employeeName}}',
    body: 'طلب {{employeeName}} سلفة بمبلغ {{amount}}، {{installmentText}}.',
    variables: ['userName', 'employeeName', 'amount', 'installmentText'],
    translations: {
      en: { title: 'Advance request from {{employeeName}}', body: '{{employeeName}} requested an advance of {{amount}}, {{installmentText}}.' },
      ur: { title: '{{employeeName}} کی ایڈوانس کی درخواست', body: '{{employeeName}} نے {{amount}} ایڈوانس کی درخواست دی ہے، {{installmentText}}۔' },
    },
  },
  ADVANCE_APPROVED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'الموافقة على سلفة',
    trigger: 'عند الموافقة على طلب سلفة الموظف (للموظف نفسه)',
    title: 'تمت الموافقة على سلفتك',
    body: 'تمت الموافقة على السلفة {{advanceNumber}} بمبلغ {{amount}}، {{installmentText}}. ستُصرف لك قريبًا. {{decisionNote}}',
    variables: ['userName', 'advanceNumber', 'amount', 'installmentText', 'decisionNote'],
    translations: {
      en: { title: 'Your advance has been approved', body: 'Advance {{advanceNumber}} of {{amount}} has been approved, {{installmentText}}. It will be paid to you soon. {{decisionNote}}' },
      ur: { title: 'آپ کا ایڈوانس منظور ہو گیا', body: 'ایڈوانس {{advanceNumber}} بمبلغ {{amount}} منظور ہو گیا ہے، {{installmentText}}۔ یہ جلد آپ کو ادا کر دیا جائے گا۔ {{decisionNote}}' },
    },
  },
  ADVANCE_REJECTED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'رفض سلفة',
    trigger: 'عند رفض طلب سلفة الموظف (للموظف نفسه)',
    title: 'لم تتم الموافقة على سلفتك',
    body: 'لم تتم الموافقة على طلب السلفة بمبلغ {{amount}}. {{decisionNote}}',
    variables: ['userName', 'amount', 'decisionNote'],
    translations: {
      en: { title: 'Your advance was not approved', body: 'Your advance request of {{amount}} was not approved. {{decisionNote}}' },
      ur: { title: 'آپ کا ایڈوانس منظور نہیں ہوا', body: '{{amount}} ایڈوانس کی آپ کی درخواست منظور نہیں ہوئی۔ {{decisionNote}}' },
    },
  },
  ADVANCE_DISBURSED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'صرف سلفة',
    trigger: 'عند صرف السلفة للموظف نقدًا أو بالتحويل (للموظف نفسه)',
    title: 'صُرفت لك السلفة {{advanceNumber}}',
    body: 'صُرف لك مبلغ {{amount}}، ويُسدَّد {{installmentText}}.',
    variables: ['userName', 'advanceNumber', 'amount', 'installmentText'],
    translations: {
      en: { title: 'Advance {{advanceNumber}} has been paid to you', body: '{{amount}} has been paid to you. Repayment: {{installmentText}}.' },
      ur: { title: 'ایڈوانس {{advanceNumber}} آپ کو ادا کر دیا گیا', body: '{{amount}} آپ کو ادا کر دیے گئے ہیں۔ واپسی: {{installmentText}}۔' },
    },
  },
  PAYSLIP_READY: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'اعتماد الراتب',
    trigger: 'عند اعتماد مسيّر رواتب الشهر (لكل موظف فيه)',
    title: 'راتب شهر {{payrollMonth}} معتمد',
    body: 'اعتُمد راتبك لشهر {{payrollMonth}}، والصافي {{netSalary}}. تجد التفاصيل في قسيمة الراتب.',
    variables: ['userName', 'payrollMonth', 'netSalary'],
    translations: {
      en: { title: 'Salary for {{payrollMonth}} approved', body: 'Your salary for {{payrollMonth}} has been approved, with a net of {{netSalary}}. See your payslip for details.' },
      ur: { title: '{{payrollMonth}} کی تنخواہ منظور', body: '{{payrollMonth}} کی آپ کی تنخواہ منظور ہو گئی ہے، خالص رقم {{netSalary}}۔ تفصیلات تنخواہ کی پرچی میں دیکھیں۔' },
    },
  },
  SALARY_PAID: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'صرف الراتب',
    trigger: 'عند تسجيل صرف راتب الموظف (للموظف نفسه)',
    title: 'صُرف راتب شهر {{payrollMonth}}',
    body: 'صُرف لك راتب شهر {{payrollMonth}} بمبلغ {{netSalary}}.',
    variables: ['userName', 'payrollMonth', 'netSalary'],
    translations: {
      en: { title: 'Salary for {{payrollMonth}} paid', body: 'Your salary for {{payrollMonth}} of {{netSalary}} has been paid.' },
      ur: { title: '{{payrollMonth}} کی تنخواہ ادا کر دی گئی', body: '{{payrollMonth}} کی آپ کی تنخواہ {{netSalary}} ادا کر دی گئی ہے۔' },
    },
  },
  SALARY_ADJUSTMENT_ADDED: {
    audience: 'STAFF',
    group: 'الموارد البشرية',
    label: 'إضافة أو خصم على الراتب',
    trigger: 'عند تسجيل مكافأة أو خصم على راتب الموظف (للموظف نفسه)',
    title: 'سُجّل على راتبك: {{adjustmentLabel}}',
    body: '{{adjustmentDetails}}',
    variables: ['userName', 'adjustmentLabel', 'adjustmentDetails'],
    translations: {
      en: { title: 'Recorded on your salary: {{adjustmentLabel}}', body: '{{adjustmentDetails}}' },
      ur: { title: 'آپ کی تنخواہ پر درج: {{adjustmentLabel}}', body: '{{adjustmentDetails}}' },
    },
  },
  STAFF_CREW_RELEASE_REQUEST: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'طلب تخلٍ عن رحلة',
    trigger: 'عند طلب مشرف أو سائق التخلي عن رحلة مسندة إليه (لمن يملك البت في الطلبات)',
    title: 'طلب تخلٍ عن رحلة {{tripCode}}',
    body: 'يطلب {{employeeName}} ({{crewRole}}) التخلي عن رحلة {{tripCode}} من {{origin}} إلى {{destination}} يوم {{departureDate}} الساعة {{departureTime}}. السبب: {{releaseReason}}',
    variables: [...TRIP, 'employeeName', 'crewRole', 'releaseReason'],
    translations: {
      en: { title: 'Release request for trip {{tripCode}}', body: '{{employeeName}} ({{crewRole}}) asks to be released from trip {{tripCode}} from {{origin}} to {{destination}} on {{departureDate}} at {{departureTime}}. Reason: {{releaseReason}}' },
      ur: { title: 'سفر {{tripCode}} سے دستبرداری کی درخواست', body: '{{employeeName}} ({{crewRole}}) سفر {{tripCode}}، {{origin}} سے {{destination}}، بتاریخ {{departureDate}} بوقت {{departureTime}}، سے دستبرداری چاہتے ہیں۔ وجہ: {{releaseReason}}' },
    },
  },
  CREW_RELEASE_APPROVED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'الموافقة على طلب التخلي',
    trigger: 'عند موافقة الإدارة على طلب التخلي عن رحلة (لصاحب الطلب)',
    title: 'تمت الموافقة على طلب التخلي',
    body: 'وافقت الإدارة على طلبك التخلي عن رحلة {{tripCode}} يوم {{departureDate}}، ولم تعد مسندة إليك. {{decisionNote}}',
    variables: [...TRIP, 'decisionNote'],
    translations: {
      en: { title: 'Release request approved', body: 'Management approved your request to be released from trip {{tripCode}} on {{departureDate}}, and it is no longer assigned to you. {{decisionNote}}' },
      ur: { title: 'دستبرداری کی درخواست منظور', body: 'انتظامیہ نے {{departureDate}} کے سفر {{tripCode}} سے دستبرداری کی آپ کی درخواست منظور کر لی ہے، اور یہ اب آپ کے ذمے نہیں۔ {{decisionNote}}' },
    },
  },
  CREW_RELEASE_REJECTED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'رفض طلب التخلي',
    trigger: 'عند رفض الإدارة طلب التخلي عن رحلة (لصاحب الطلب)',
    title: 'رُفض طلب التخلي عن رحلة {{tripCode}}',
    body: 'لم توافق الإدارة على طلبك التخلي عن رحلة {{tripCode}} يوم {{departureDate}}، وما زالت مسندة إليك. {{decisionNote}}',
    variables: [...TRIP, 'decisionNote'],
    translations: {
      en: { title: 'Release request for trip {{tripCode}} declined', body: 'Management did not approve your request to be released from trip {{tripCode}} on {{departureDate}}, and it is still assigned to you. {{decisionNote}}' },
      ur: { title: 'سفر {{tripCode}} سے دستبرداری کی درخواست مسترد', body: 'انتظامیہ نے {{departureDate}} کے سفر {{tripCode}} سے دستبرداری کی آپ کی درخواست منظور نہیں کی، اور یہ بدستور آپ کے ذمے ہے۔ {{decisionNote}}' },
    },
  },
  STAFF_PENALTY_ISSUED: {
    audience: 'STAFF',
    group: 'الموظفون',
    label: 'تسجيل جزاء',
    trigger: 'عند تسجيل تنبيه أو إنذار أو خصم أو جزاء على موظف (للموظف نفسه)',
    title: 'سُجّل عليك {{penaltyType}}',
    body: '{{penaltyDetails}}',
    variables: ['userName', 'penaltyType', 'penaltyDetails'],
    translations: {
      en: { title: 'Recorded against you: {{penaltyType}}', body: '{{penaltyDetails}}' },
      ur: { title: 'آپ کے خلاف درج: {{penaltyType}}', body: '{{penaltyDetails}}' },
    },
  },
  CASH_HANDOVER_CLAIM: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'مطالبة بتسليم النقد',
    trigger: 'عند مطالبة مدير للموظف بتسليم النقد الذي عنده لأمين الصندوق من «تتبع الأموال» (للموظف نفسه)',
    title: 'مطلوب تسليم النقد الذي عندك',
    body: 'يطلب منك {{senderName}} تسليم {{amount}} لأمين الصندوق. {{message}}',
    variables: ['userName', 'senderName', 'amount', 'message'],
    translations: {
      en: { title: 'Please hand in the cash you hold', body: '{{senderName}} asks you to hand {{amount}} to the treasurer. {{message}}' },
      ur: { title: 'آپ کے پاس موجود نقد جمع کروائیں', body: '{{senderName}} آپ سے {{amount}} خزانچی کو جمع کروانے کا کہہ رہے ہیں۔ {{message}}' },
    },
  },
  CASH_RECEIPTS_BLOCKED: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'إيقاف القبض النقدي أو رفعه',
    trigger: 'عند إيقاف قبض النقد على الموظف أو رفع الإيقاف من «تتبع الأموال» (للموظف نفسه)',
    title: '{{message}}',
    body: '{{penaltyDetails}}',
    variables: ['userName', 'message', 'penaltyDetails'],
    translations: {
      en: { title: '{{message}}', body: '{{penaltyDetails}}' },
      ur: { title: '{{message}}', body: '{{penaltyDetails}}' },
    },
  },
  CREW_COLLEAGUE_REPORT: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'بلاغ من زميل',
    trigger: 'عند تسجيل أحد طاقم الرحلة بلاغًا (لبقية الطاقم)',
    title: 'بلاغ على رحلتك: {{reportType}}',
    body: 'سجل {{reporterName}} بلاغًا على رحلة {{tripCode}}: {{reportDetails}}',
    variables: [...TRIP, 'reporterName', 'reportType', 'reportDetails', 'reportCode', 'reportCategory'],
    translations: {
      en: { title: 'Report on your trip: {{reportType}}', body: '{{reporterName}} filed a report on trip {{tripCode}}: {{reportDetails}}' },
      ur: { title: 'آپ کے سفر پر رپورٹ: {{reportType}}', body: '{{reporterName}} نے سفر {{tripCode}} پر رپورٹ درج کی: {{reportDetails}}' },
    },
  },
  STAFF_NEW_BOOKING: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'حجز جديد',
    trigger: 'عند إتمام حجز جديد (لمن يملك عرض الحجوزات)',
    title: 'حجز جديد',
    body: 'حجز {{customerName}} {{passengerCount}} مقعد على رحلة {{tripCode}}. رقم الحجز {{bookingReference}}.',
    variables: STAFF_BOOKING,
    translations: {
      en: { title: 'New booking', body: '{{customerName}} booked {{passengerCount}} seat(s) on trip {{tripCode}}. Booking number {{bookingReference}}.' },
      ur: { title: 'نئی بکنگ', body: '{{customerName}} نے سفر {{tripCode}} پر {{passengerCount}} سیٹیں بک کیں۔ بکنگ نمبر {{bookingReference}}۔' },
    },
  },
  STAFF_STAY_CANCEL_REQUEST: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'طلب إلغاء حجز سكن',
    trigger: 'عند طلب عميل إلغاء حجز سكن فقط (لمن يملك حجز الغرف)',
    title: 'طلب إلغاء سكن بانتظار المراجعة',
    body: 'طلب {{customerName}} إلغاء حجز السكن {{bookingReference}} في {{hotelName}} (الدخول {{checkInDate}}). السبب: {{cancelReason}}.',
    variables: ['userName', 'bookingReference', 'hotelName', 'checkInDate', 'customerName', 'customerPhone', 'cancelReason'],
    translations: {
      en: { title: 'Stay cancellation request awaiting review', body: '{{customerName}} requested to cancel stay booking {{bookingReference}} at {{hotelName}} (check-in {{checkInDate}}). Reason: {{cancelReason}}.' },
      ur: { title: 'رہائش کی منسوخی کی درخواست جائزے کی منتظر', body: '{{customerName}} نے {{hotelName}} میں رہائش کی بکنگ {{bookingReference}} (چیک اِن {{checkInDate}}) کی منسوخی کی درخواست کی ہے۔ وجہ: {{cancelReason}}۔' },
    },
  },
  STAFF_CANCELLATION_REQUEST: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'طلب إلغاء جديد',
    trigger: 'عند طلب عميل إلغاء حجزه (لمن يملك مراجعة الإلغاء)',
    title: 'طلب إلغاء بانتظار المراجعة',
    body: 'طلب {{customerName}} إلغاء الحجز {{bookingReference}} على رحلة {{tripCode}}. السبب: {{cancelReason}}.',
    variables: [...STAFF_BOOKING, 'cancelReason'],
    translations: {
      en: { title: 'Cancellation request awaiting review', body: '{{customerName}} requested to cancel booking {{bookingReference}} on trip {{tripCode}}. Reason: {{cancelReason}}.' },
      ur: { title: 'منسوخی کی درخواست جائزے کی منتظر', body: '{{customerName}} نے سفر {{tripCode}} پر بکنگ {{bookingReference}} کی منسوخی کی درخواست کی ہے۔ وجہ: {{cancelReason}}۔' },
    },
  },
  STAFF_BOOKING_EDIT_REQUEST: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'طلب تعديل حجز من الموقع',
    trigger: 'عند طلب عميل من الموقع نقل حجزه إلى موعد آخر (لمن يملك طلبات تعديل الحجز)',
    title: 'طلب تعديل حجز بانتظار التنفيذ',
    body: 'طلب {{customerName}} من الموقع تعديل الحجز {{bookingReference}} على رحلة {{tripCode}}. تجده في «طلبات تعديل الحجز».',
    variables: STAFF_BOOKING,
    translations: {
      en: { title: 'Booking change request waiting', body: '{{customerName}} asked on the website to change booking {{bookingReference}} on trip {{tripCode}}.' },
      ur: { title: 'بکنگ میں تبدیلی کی درخواست', body: '{{customerName}} نے ویب سائٹ سے سفر {{tripCode}} پر بکنگ {{bookingReference}} میں تبدیلی کی درخواست کی ہے۔' },
    },
  },
  STAFF_CONTACT_MESSAGE: {
    audience: 'STAFF',
    group: 'المحادثات',
    label: 'رسالة جديدة من «تواصل معنا»',
    trigger: 'عند إرسال زائر الموقع رسالة من صفحة تواصل معنا (لمن يملك رسائل الموقع)',
    title: 'رسالة جديدة من الموقع: {{customerName}}',
    body: 'كتب {{customerName}} ({{customerPhone}}) من صفحة تواصل معنا: {{message}}',
    variables: ['userName', 'customerName', 'customerPhone', 'message'],
    translations: {
      en: { title: 'New website message: {{customerName}}', body: '{{customerName}} ({{customerPhone}}) wrote from the contact page: {{message}}' },
      ur: { title: 'ویب سائٹ سے نیا پیغام: {{customerName}}', body: '{{customerName}} ({{customerPhone}}) نے رابطہ صفحے سے لکھا: {{message}}' },
    },
  },
  STAFF_REFUND_PENDING: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'استرداد بانتظار التنفيذ',
    trigger: 'عند قبول إلغاء مبلغه يعود إلى وسيلة الدفع الأصلية (لمن يملك تنفيذ الاستردادات)',
    title: 'استرداد بانتظار التنفيذ',
    body: 'أعد {{amount}} إلى {{refundMethod}} عن الحجز {{bookingReference}} للعميل {{customerName}}.',
    variables: [...STAFF_BOOKING, 'amount', 'refundMethod'],
    translations: {
      en: { title: 'Refund awaiting processing', body: 'Return {{amount}} to {{refundMethod}} for booking {{bookingReference}} of customer {{customerName}}.' },
      ur: { title: 'رقم کی واپسی زیرِ التوا', body: 'گاہک {{customerName}} کی بکنگ {{bookingReference}} کی رقم {{amount}} واپس {{refundMethod}} پر بھیجیں۔' },
    },
  },
  STAFF_TRIP_STOPPED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'توقف رحلة جارية',
    trigger: 'عند إبلاغ طاقم الرحلة عن عطل أو ظرف طارئ أوقف الرحلة (لمن يملك بدء الرحلات وإيقافها)',
    title: 'توقفت رحلة {{tripCode}}',
    body: 'أوقف {{senderName}} رحلة {{tripCode}}: {{stopReason}}. {{updateNote}}',
    variables: [...TRIP, 'senderName', 'stopReason', 'updateNote'],
    translations: {
      en: { title: 'Trip {{tripCode}} has stopped', body: '{{senderName}} stopped trip {{tripCode}}: {{stopReason}}. {{updateNote}}' },
      ur: { title: 'سفر {{tripCode}} رک گیا', body: '{{senderName}} نے سفر {{tripCode}} روک دیا: {{stopReason}}۔ {{updateNote}}' },
    },
  },
  STAFF_TRIP_SOS: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'استغاثة من طاقم رحلة',
    trigger: 'عند إرسال أحد طاقم الرحلة استغاثة (لمن يملك عرض البلاغات)',
    title: 'استغاثة عاجلة: رحلة {{tripCode}}',
    body: 'استغاثة من {{reporterName}} على رحلة {{tripCode}} ({{reportCode}}): {{reportDetails}}',
    variables: [...TRIP, 'reporterName', 'reportType', 'reportDetails', 'reportCode', 'reportCategory'],
    translations: {
      en: { title: 'Urgent SOS: trip {{tripCode}}', body: 'SOS from {{reporterName}} on trip {{tripCode}} ({{reportCode}}): {{reportDetails}}' },
      ur: { title: 'فوری ہنگامی اپیل: سفر {{tripCode}}', body: 'سفر {{tripCode}} پر {{reporterName}} کی طرف سے ہنگامی اپیل ({{reportCode}}): {{reportDetails}}' },
    },
  },
  STAFF_SUPERVISOR_APP_NOT_OPENED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'المشرف لم يفتح التطبيق قبل الانطلاق',
    trigger: 'قبل انطلاق الرحلة بالمدة المحددة في الإعدادات إن لم يفتح أي مشرف مسند إليها التطبيق (لمن يملك إدارة الرحلات)',
    title: 'المشرف لم يفتح التطبيق: رحلة {{tripCode}}',
    body: '{{employeeName}} لم يفتح تطبيق المشرف، ورحلة {{tripCode}} من {{origin}} إلى {{destination}} تنطلق الساعة {{departureTime}}. تواصل معه.',
    variables: [...TRIP, 'employeeName'],
    translations: {
      en: { title: 'Supervisor has not opened the app: trip {{tripCode}}', body: '{{employeeName}} has not opened the supervisor app, and trip {{tripCode}} from {{origin}} to {{destination}} departs at {{departureTime}}. Please contact them.' },
      ur: { title: 'نگران نے ایپ نہیں کھولی: سفر {{tripCode}}', body: '{{employeeName}} نے نگران ایپ نہیں کھولی، اور سفر {{tripCode}}، {{origin}} سے {{destination}}، {{departureTime}} بجے روانہ ہوگا۔ ان سے رابطہ کریں۔' },
    },
  },
  STAFF_TRACKING_SILENT: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'انقطاع موقع الحافلة أثناء الرحلة',
    trigger: 'عند انقطاع موقع حافلة رحلة منطلقة (من الجوال وجهاز GPS) المدة المحددة في الإعدادات (لمن يملك إدارة الرحلات)',
    title: 'انقطع موقع الحافلة: رحلة {{tripCode}}',
    body: 'لم يصل موقع حافلة رحلة {{tripCode}} من {{origin}} إلى {{destination}} منذ {{minutes}} دقيقة. المشرف: {{employeeName}}.',
    variables: [...TRIP, 'minutes', 'employeeName'],
    translations: {
      en: { title: 'Bus position lost: trip {{tripCode}}', body: 'No position has arrived from the bus of trip {{tripCode}} from {{origin}} to {{destination}} for {{minutes}} minutes. Supervisor: {{employeeName}}.' },
      ur: { title: 'بس کا مقام منقطع: سفر {{tripCode}}', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، کی بس کا مقام {{minutes}} منٹ سے موصول نہیں ہوا۔ نگران: {{employeeName}}۔' },
    },
  },
  CREW_OPEN_APP_REMINDER: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'تذكير المشرف بفتح التطبيق',
    trigger: 'مع تنبيه المكتب بأن المشرف لم يفتح التطبيق قبل الانطلاق',
    title: 'افتح التطبيق: رحلة {{tripCode}}',
    body: 'رحلة {{tripCode}} من {{origin}} إلى {{destination}} تنطلق الساعة {{departureTime}}. افتح التطبيق وابدأ بث موقع الحافلة.',
    variables: TRIP,
    translations: {
      en: { title: 'Open the app: trip {{tripCode}}', body: 'Trip {{tripCode}} from {{origin}} to {{destination}} departs at {{departureTime}}. Open the app and start sharing the bus location.' },
      ur: { title: 'ایپ کھولیں: سفر {{tripCode}}', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، {{departureTime}} بجے روانہ ہوگا۔ ایپ کھولیں اور بس کا مقام شیئر کرنا شروع کریں۔' },
    },
  },
  CREW_TRACKING_SILENT_REMINDER: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'تذكير المشرف بانقطاع بث الموقع',
    trigger: 'مع تنبيه المكتب بانقطاع موقع الحافلة أثناء الرحلة',
    title: 'توقف بث موقع الحافلة',
    body: 'لم يصل موقع رحلة {{tripCode}} منذ {{minutes}} دقيقة. افتح التطبيق وتأكد من تشغيل بث الموقع.',
    variables: [...TRIP, 'minutes'],
    translations: {
      en: { title: 'Bus location sharing stopped', body: 'No position has arrived for trip {{tripCode}} for {{minutes}} minutes. Open the app and make sure location sharing is on.' },
      ur: { title: 'بس کے مقام کی ترسیل رک گئی', body: 'سفر {{tripCode}} کا مقام {{minutes}} منٹ سے موصول نہیں ہوا۔ ایپ کھولیں اور یقینی بنائیں کہ مقام کی ترسیل آن ہے۔' },
    },
  },
  STAFF_SOS_ESCALATED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'تصعيد استغاثة لم يُقرّ باستلامها',
    trigger: 'عند مرور دقيقتين على استغاثة دون إقرار أحد باستلامها (للمدراء ومن يملك إدارة البلاغات)',
    title: 'تصعيد: استغاثة بلا استجابة على رحلة {{tripCode}}',
    body: 'لم يُقرّ أحد باستلام استغاثة {{reporterName}} ({{reportCode}}) على رحلة {{tripCode}} منذ دقيقتين: {{reportDetails}}',
    variables: [...TRIP, 'reporterName', 'reportType', 'reportDetails', 'reportCode', 'reportCategory'],
    translations: {
      en: { title: 'Escalation: unanswered SOS on trip {{tripCode}}', body: 'Nobody has acknowledged the SOS from {{reporterName}} ({{reportCode}}) on trip {{tripCode}} for two minutes: {{reportDetails}}' },
      ur: { title: 'اضافہ: سفر {{tripCode}} پر جواب طلب ہنگامی اپیل', body: 'سفر {{tripCode}} پر {{reporterName}} کی ہنگامی اپیل ({{reportCode}}) کی وصولی دو منٹ سے کسی نے تسلیم نہیں کی: {{reportDetails}}' },
    },
  },
  STAFF_CREW_READY: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'تأكيد جاهزية الطاقم',
    trigger: 'عند تأكيد المشرف جاهزية الطاقم من تطبيق الفريق (لمن يملك تشغيل الرحلات أو إدارتها)',
    title: 'الطاقم جاهز لرحلة {{tripCode}}',
    body: 'أكد {{senderName}} جاهزية طاقم رحلة {{tripCode}} ({{origin}} ← {{destination}}) المنطلقة {{departureTime}}.',
    variables: [...TRIP, 'senderName'],
    translations: {
      en: { title: 'Crew ready for trip {{tripCode}}', body: '{{senderName}} confirmed the crew of trip {{tripCode}} ({{origin}} → {{destination}}) is ready for its {{departureTime}} departure.' },
      ur: { title: 'سفر {{tripCode}} کا عملہ تیار ہے', body: '{{senderName}} نے سفر {{tripCode}} ({{origin}} ← {{destination}}) کے عملے کی تیاری کی تصدیق کر دی، روانگی {{departureTime}}۔' },
    },
  },
  STAFF_RADIO_INVITE: {
    audience: 'STAFF',
    group: 'اللاسلكي',
    label: 'دعوة لقناة لاسلكي',
    trigger: 'عند دعوة موظف لقناة لاسلكي من لوحة التحكم (للموظف المدعو)',
    title: 'دعوة لقناة {{channelName}}',
    body: 'دعاك {{senderName}} للانضمام لقناة اللاسلكي «{{channelName}}». افتح اللاسلكي في تطبيق الفريق لقبول الدعوة.',
    variables: ['channelName', 'senderName'],
    translations: {
      en: { title: 'Invitation to {{channelName}}', body: '{{senderName}} invited you to the radio channel "{{channelName}}". Open the radio in the team app to accept.' },
      ur: { title: '{{channelName}} کی دعوت', body: '{{senderName}} نے آپ کو وائرلیس چینل «{{channelName}}» میں شامل ہونے کی دعوت دی۔ قبول کرنے کے لیے ٹیم ایپ میں وائرلیس کھولیں۔' },
    },
  },
  STAFF_RADIO_EMERGENCY: {
    audience: 'STAFF',
    group: 'اللاسلكي',
    label: 'رسالة على قناة الطوارئ',
    trigger: 'عند تحدث أحد على قناة الطوارئ في اللاسلكي (لكل من يستخدم اللاسلكي، فيصل حتى لمن أغلق التطبيق)',
    title: 'طوارئ: {{senderName}} على اللاسلكي',
    body: 'تحدث {{senderName}} على قناة الطوارئ. افتح اللاسلكي في تطبيق الفريق لسماع الرسالة.',
    variables: ['senderName'],
    translations: {
      en: { title: 'Emergency: {{senderName}} on the radio', body: '{{senderName}} spoke on the emergency channel. Open the radio in the team app to hear it.' },
      ur: { title: 'ایمرجنسی: {{senderName}} وائرلیس پر', body: '{{senderName}} نے ایمرجنسی چینل پر بات کی۔ سننے کے لیے ٹیم ایپ میں وائرلیس کھولیں۔' },
    },
  },
  STAFF_RADIO_ADDED: {
    audience: 'STAFF',
    group: 'اللاسلكي',
    label: 'إضافة لقناة لاسلكي',
    trigger: 'عند إضافة موظف لقناة لاسلكي من لوحة التحكم (للموظف المضاف)',
    title: 'أُضفت لقناة {{channelName}}',
    body: 'أضافك {{senderName}} لقناة اللاسلكي «{{channelName}}»، وتجدها الآن في اللاسلكي بتطبيق الفريق.',
    variables: ['channelName', 'senderName'],
    translations: {
      en: { title: 'Added to {{channelName}}', body: '{{senderName}} added you to the radio channel "{{channelName}}". You will find it in the team app radio.' },
      ur: { title: 'آپ کو {{channelName}} میں شامل کیا گیا', body: '{{senderName}} نے آپ کو وائرلیس چینل «{{channelName}}» میں شامل کیا، یہ اب ٹیم ایپ کے وائرلیس میں ہے۔' },
    },
  },
  CREW_URGENT_BROADCAST: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'بث عاجل من العمليات',
    trigger: 'عند إرسال العمليات بثًا عاجلًا للطواقم، ويتكرر كل دقيقتين لمن لم يؤكد الاستلام (يرن بقناة التنبيهات العاجلة)',
    title: 'بث عاجل من {{senderName}}',
    body: '{{message}}',
    variables: ['userName', 'senderName', 'message'],
    requires: ['message'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'Urgent broadcast from {{senderName}}', body: '{{message}}' },
      ur: { title: '{{senderName}} کی طرف سے فوری نشریہ', body: '{{message}}' },
    },
  },
  CREW_SOS_ACKNOWLEDGED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'استلام الاستغاثة',
    trigger: 'عند إقرار المكتب باستلام استغاثة (لطاقم الرحلة)',
    title: 'تم استلام استغاثتك {{reportCode}}',
    body: 'استلم {{senderName}} من المكتب استغاثتك على رحلة {{tripCode}} ويتابعها الآن.',
    variables: [...TRIP, 'reportCode', 'senderName'],
    translations: {
      en: { title: 'Your SOS {{reportCode}} was received', body: '{{senderName}} at the office received your SOS on trip {{tripCode}} and is following it now.' },
      ur: { title: 'آپ کی ہنگامی اپیل {{reportCode}} موصول ہو گئی', body: 'دفتر سے {{senderName}} نے سفر {{tripCode}} پر آپ کی ہنگامی اپیل وصول کر لی ہے اور اب اس کی پیروی کر رہے ہیں۔' },
    },
  },
  STAFF_REPORT_UPDATED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'تحديث من الطاقم على بلاغ',
    trigger: 'عند إضافة أحد طاقم الرحلة تحديثًا على بلاغ (لمن يملك عرض البلاغات)',
    title: 'تحديث على البلاغ {{reportCode}}',
    body: 'كتب {{senderName}} على البلاغ {{reportCode}} في رحلة {{tripCode}}: {{updateNote}}',
    variables: [...TRIP, 'reportCode', 'updateNote', 'senderName'],
    translations: {
      en: { title: 'Update on report {{reportCode}}', body: '{{senderName}} wrote on report {{reportCode}} for trip {{tripCode}}: {{updateNote}}' },
      ur: { title: 'رپورٹ {{reportCode}} پر اپ ڈیٹ', body: '{{senderName}} نے سفر {{tripCode}} کی رپورٹ {{reportCode}} پر لکھا: {{updateNote}}' },
    },
  },
  CREW_REPORT_UPDATED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'تحديث على بلاغ',
    trigger: 'عند تغيير حالة بلاغ أو إضافة ملاحظة عليه (لطاقم الرحلة)',
    title: 'تحديث على البلاغ {{reportCode}}',
    body: 'البلاغ {{reportCode}} في رحلة {{tripCode}}. {{reportStatus}} {{updateNote}}',
    variables: [...TRIP, 'reportCode', 'reportStatus', 'updateNote', 'senderName'],
    translations: {
      en: { title: 'Update on report {{reportCode}}', body: 'Report {{reportCode}} on trip {{tripCode}}. {{reportStatus}} {{updateNote}}' },
      ur: { title: 'رپورٹ {{reportCode}} پر اپ ڈیٹ', body: 'سفر {{tripCode}} کی رپورٹ {{reportCode}}۔ {{reportStatus}} {{updateNote}}' },
    },
  },
  CREW_TRIP_STATUS_CHANGED: {
    audience: 'STAFF',
    group: 'طاقم الرحلة',
    label: 'تحديث زميل لمكان الحافلة',
    trigger: 'عند تحديث أحد الطاقم حالة الرحلة (لبقية الطاقم)',
    title: 'تحديث مكان الحافلة',
    body: 'حدّث {{senderName}} رحلة {{tripCode}}: {{currentPoint}}.',
    variables: [...TRIP, 'senderName', 'currentPoint'],
    translations: {
      en: { title: 'Bus location update', body: '{{senderName}} updated trip {{tripCode}}: {{currentPoint}}.' },
      ur: { title: 'بس کے مقام کی اپ ڈیٹ', body: '{{senderName}} نے سفر {{tripCode}} اپ ڈیٹ کیا: {{currentPoint}}۔' },
    },
  },
  BUS_AT_YOUR_POINT: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'وصول الحافلة إلى نقطة المسافر',
    trigger: 'عند تحديد الطاقم أن الحافلة في نقطة التجمع الخاصة بالحجز',
    title: 'الحافلة وصلت إلى نقطتك',
    body: 'الحافلة الآن في {{currentPoint}}، نقطة صعودك في الحجز {{bookingReference}}. توجه إليها بتذكرتك.',
    variables: [...BOOKING, 'currentPoint'],
    translations: {
      en: { title: 'The bus has reached your point', body: 'The bus is now at {{currentPoint}}, your boarding point for booking {{bookingReference}}. Please head there with your ticket.' },
      ur: { title: 'بس آپ کے مقام پر پہنچ گئی', body: 'بس اب {{currentPoint}} پر ہے، جو بکنگ {{bookingReference}} میں آپ کے سوار ہونے کا مقام ہے۔ اپنا ٹکٹ لے کر وہاں پہنچیں۔' },
    },
  },
  BUS_ON_ROAD: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'انطلاق الحافلة من نقطة',
    trigger: 'عند تحديد الطاقم أن الحافلة في الطريق، لمن لم يصعد بعد',
    title: 'الحافلة في الطريق',
    body: 'غادرت حافلة رحلتك {{currentPoint}} وهي في الطريق الآن. نقطة صعودك {{boardingPoint}}.',
    variables: [...BOOKING, 'currentPoint'],
    translations: {
      en: { title: 'The bus is on its way', body: 'Your trip\'s bus has left {{currentPoint}} and is now on the road. Your boarding point is {{boardingPoint}}.' },
      ur: { title: 'بس راستے میں ہے', body: 'آپ کے سفر کی بس {{currentPoint}} سے روانہ ہو کر اب راستے میں ہے۔ آپ کے سوار ہونے کا مقام {{boardingPoint}} ہے۔' },
    },
  },
  TRIP_PAUSED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'توقف الرحلة مؤقتًا',
    trigger: 'عند إيقاف رحلة جارية بسبب عطل في الحافلة أو ظرف طارئ (الإيقاف الإداري لا يُبلَّغ للمسافرين)',
    title: 'توقفت رحلتك مؤقتًا',
    body: 'توقفت رحلة {{origin}} ← {{destination}} مؤقتًا: {{stopReason}}. نعمل على معالجة الأمر وسنبلغك فور استئنافها. {{updateNote}}',
    variables: [...BOOKING, 'stopReason', 'updateNote'],
    translations: {
      en: { title: 'Your trip is paused', body: 'The trip {{origin}} → {{destination}} is paused: {{stopReason}}. We are dealing with it and will let you know as soon as it resumes. {{updateNote}}' },
      ur: { title: 'آپ کا سفر عارضی طور پر رکا ہوا ہے', body: 'سفر {{origin}} ← {{destination}} عارضی طور پر رک گیا ہے: {{stopReason}}۔ ہم اسے حل کر رہے ہیں اور دوبارہ شروع ہوتے ہی آپ کو مطلع کریں گے۔ {{updateNote}}' },
    },
  },
  TRIP_RESUMED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'استئناف الرحلة',
    trigger: 'عند استئناف رحلة توقفت بسبب عطل أو ظرف طارئ',
    title: 'استؤنفت رحلتك',
    body: 'استأنفت رحلة {{origin}} ← {{destination}} مسيرها. شكرًا لصبركم.',
    variables: BOOKING,
    translations: {
      en: { title: 'Your trip has resumed', body: 'The trip {{origin}} → {{destination}} is on its way again. Thank you for your patience.' },
      ur: { title: 'آپ کا سفر دوبارہ شروع ہو گیا', body: 'سفر {{origin}} ← {{destination}} دوبارہ روانہ ہو گیا ہے۔ آپ کے صبر کا شکریہ۔' },
    },
  },
  TICKET_LATE: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'التأخر عن نقطة الصعود',
    trigger: 'تلقائيًا عند مغادرة الحافلة نقطة صعود المسافر ولم تُمسح تذكرته وما زالت هناك نقاط بعدها',
    title: 'تأخرت عن نقطة صعودك',
    body: 'غادرت الحافلة {{boardingPoint}} ولم يُسجَّل صعودك في الحجز {{bookingReference}}. يمكنك اللحاق بها من: {{nextPoints}}. توجه إليها الآن ومعك تذكرتك.',
    variables: [...BOOKING, 'nextPoints'],
    expiresMinutes: 60,
    translations: {
      en: { title: 'You missed your boarding point', body: 'The bus has left {{boardingPoint}} and booking {{bookingReference}} has not boarded. You can still catch it at: {{nextPoints}}. Please go there now with your ticket.' },
      ur: { title: 'آپ اپنے سوار ہونے کے مقام سے رہ گئے', body: 'بس {{boardingPoint}} سے روانہ ہو چکی ہے اور بکنگ {{bookingReference}} کی سواری درج نہیں ہوئی۔ آپ اسے یہاں سے پکڑ سکتے ہیں: {{nextPoints}}۔ اپنا ٹکٹ لے کر ابھی وہاں پہنچیں۔' },
    },
  },
  TICKET_STOPPED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'إيقاف التذكرة',
    trigger: 'تلقائيًا عند مغادرة الحافلة كل نقاط الصعود أو انتهاء وقت الصعود ولم تُمسح التذكرة',
    title: 'تذكرتك موقوفة',
    body: 'لم يُسجَّل صعودك في الحجز {{bookingReference}} ولم تعد هناك نقطة صعود متاحة، فأُوقفت التذكرة. تواصل مع الدعم من صفحة التذكرة لحل المشكلة أو بحث التعويض.',
    variables: BOOKING,
    translations: {
      en: { title: 'Your ticket has been stopped', body: 'Booking {{bookingReference}} has not boarded and no boarding point is left, so the ticket has been stopped. Contact support from the ticket page to resolve this or ask about compensation.' },
      ur: { title: 'آپ کا ٹکٹ روک دیا گیا ہے', body: 'بکنگ {{bookingReference}} کی سواری درج نہیں ہوئی اور سوار ہونے کا کوئی مقام باقی نہیں، اس لیے ٹکٹ روک دیا گیا ہے۔ مسئلہ حل کرنے یا معاوضے کے لیے ٹکٹ کے صفحے سے سپورٹ سے رابطہ کریں۔' },
    },
  },
  TICKET_COMPENSATED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'تعويض تذكرة موقوفة',
    trigger: 'عند صرف تعويض عن تذكرة موقوفة، من موظف أو تلقائيًا',
    title: 'أضفنا تعويضًا إلى محفظتك',
    body: 'أضفنا {{amount}} إلى محفظتك تعويضًا عن الحجز {{bookingReference}}. رصيدك الآن {{walletBalance}}.',
    variables: [...BOOKING, 'amount', 'walletBalance'],
    translations: {
      en: { title: 'Compensation added to your wallet', body: 'We added {{amount}} to your wallet as compensation for booking {{bookingReference}}. Your balance is now {{walletBalance}}.' },
      ur: { title: 'معاوضہ آپ کے والٹ میں شامل', body: 'ہم نے بکنگ {{bookingReference}} کے معاوضے کے طور پر {{amount}} آپ کے والٹ میں شامل کر دیے۔ آپ کا بیلنس اب {{walletBalance}} ہے۔' },
    },
  },
  BUS_ARRIVED: {
    audience: 'PASSENGER',
    group: 'الرحلات',
    label: 'وصول الرحلة',
    trigger: 'عند تحديد الطاقم أن الحافلة وصلت إلى وجهتها',
    title: 'وصلت رحلتك',
    body: 'وصلت الحافلة إلى {{destination}}. حمدًا لله على السلامة.',
    variables: BOOKING,
    translations: {
      en: { title: 'Your trip has arrived', body: 'The bus has arrived in {{destination}}. Praise be to God for your safe arrival.' },
      ur: { title: 'آپ کا سفر پہنچ گیا', body: 'بس {{destination}} پہنچ گئی ہے۔ الحمدللہ، آپ بخیریت پہنچ گئے۔' },
    },
  },
  STAFF_TRIP_REPORT: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'بلاغ من طاقم رحلة',
    trigger: 'عند تسجيل الطاقم بلاغًا (لمن يملك عرض الكشوفات)',
    title: 'بلاغ جديد: {{reportType}}',
    body: 'بلاغ من {{reporterName}} على رحلة {{tripCode}}: {{reportDetails}}',
    variables: [...TRIP, 'reporterName', 'reportType', 'reportDetails', 'reportCode', 'reportCategory'],
    translations: {
      en: { title: 'New report: {{reportType}}', body: 'Report from {{reporterName}} on trip {{tripCode}}: {{reportDetails}}' },
      ur: { title: 'نئی رپورٹ: {{reportType}}', body: 'سفر {{tripCode}} پر {{reporterName}} کی رپورٹ: {{reportDetails}}' },
    },
  },
  STAFF_FIXED_TRIP_DRAFTED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'مسودة رحلة ثابتة',
    trigger: 'عند إنشاء نسخة السنة القادمة من رحلة سنوية، أو مسودات الشهر القادم من رحلة أسبوعية (لمن يملك إدارة الرحلات)',
    title: 'مسودة رحلة ثابتة {{tripCode}}',
    body: 'أُنشئت رحلة {{tripCode}} من {{origin}} إلى {{destination}} يوم {{departureDate}} كمسودة. راجعها وأسند الباص والطاقم ثم انشرها.',
    variables: TRIP,
    translations: {
      en: { title: 'Fixed trip draft {{tripCode}}', body: 'Trip {{tripCode}} from {{origin}} to {{destination}} on {{departureDate}} has been created as a draft. Review it, assign the bus and crew, then publish it.' },
      ur: { title: 'مستقل سفر کا مسودہ {{tripCode}}', body: 'سفر {{tripCode}}، {{origin}} سے {{destination}}، بتاریخ {{departureDate}}، مسودے کے طور پر بنایا گیا ہے۔ اس کا جائزہ لیں، بس اور عملہ مقرر کریں، پھر اسے شائع کریں۔' },
    },
  },
  STAFF_CUSTOMER_COMPLAINT: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'شكوى عميل من التطبيق',
    trigger: 'عند إرسال عميل شكوى من التطبيق (لمن يملك عرض شكاوى العملاء)',
    title: 'شكوى جديدة {{complaintReference}}: {{complaintCategory}}',
    body: 'أرسل {{customerName}} شكوى عن {{complaintCategory}} من التطبيق. افتحها من صفحة الشكاوى للرد عليها.',
    variables: ['userName', 'complaintReference', 'complaintCategory', 'customerName', 'customerPhone'],
    translations: {
      en: { title: 'New complaint {{complaintReference}}', body: '{{customerName}} sent a complaint ({{complaintCategory}}) from the app. Open it from the complaints page to reply.' },
      ur: { title: 'نئی شکایت {{complaintReference}}', body: '{{customerName}} نے ایپ سے شکایت ({{complaintCategory}}) بھیجی ہے۔ جواب دینے کے لیے شکایات کا صفحہ کھولیں۔' },
    },
  },
  STAFF_HOTEL_COMPLAINT: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'شكوى فندق جديدة',
    trigger: 'عند تسجيل شكوى فندق، من التطبيق أو اللوحة (لمن يملك عرض الفنادق أو شكاوى العملاء)',
    title: 'شكوى جديدة {{complaintReference}}',
    body: 'شكوى على {{hotelName}}: {{complaintSubject}}. سجلها {{complaintAuthor}}.',
    variables: ['userName', 'hotelName', 'complaintReference', 'complaintSubject', 'complaintAuthor'],
    translations: {
      en: { title: 'New complaint {{complaintReference}}', body: 'Complaint about {{hotelName}}: {{complaintSubject}}. Recorded by {{complaintAuthor}}.' },
      ur: { title: 'نئی شکایت {{complaintReference}}', body: 'ہوٹل {{hotelName}} کے بارے میں شکایت: {{complaintSubject}}۔ درج کنندہ: {{complaintAuthor}}۔' },
    },
  },
  PAYMENT_COLLECTED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'استلام دفعة',
    trigger: 'عند تسجيل دفعة على الحجز من صفحة المتبقي والتحصيل',
    title: 'استلمنا دفعتك',
    body: 'استلمنا {{amount}} للحجز {{bookingReference}}، والمتبقي {{remainingAmount}}.',
    variables: [...BOOKING, 'amount', 'remainingAmount'],
    translations: {
      en: { title: 'We received your payment', body: 'We received {{amount}} for booking {{bookingReference}}. Remaining: {{remainingAmount}}.' },
      ur: { title: 'آپ کی ادائیگی موصول ہو گئی', body: 'ہمیں بکنگ {{bookingReference}} کے لیے {{amount}} موصول ہو گئے ہیں، باقی رقم {{remainingAmount}} ہے۔' },
    },
  },
  BRANCH_ASSIGNED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'تعيين في فرع',
    trigger: 'عند إضافة موظف إلى فرع أو تعيينه مديرًا له',
    title: 'تم تعيينك في فرع',
    body: 'أصبحت تعمل في {{branchName}}. حجوزاتك وصندوقك من الآن على هذا الفرع.',
    variables: ['userName', 'branchName'],
    translations: {
      en: { title: 'You have been assigned to a branch', body: 'You now work at {{branchName}}. From now on, your bookings and cash box belong to this branch.' },
      ur: { title: 'آپ کو ایک برانچ میں مقرر کیا گیا', body: 'اب آپ {{branchName}} میں کام کریں گے۔ اب سے آپ کی بکنگز اور کیش باکس اسی برانچ کے تحت ہوں گے۔' },
    },
  },
  CHAT_ASSIGNED: {
    audience: 'STAFF',
    group: 'المحادثات',
    label: 'تحويل محادثة إليك',
    trigger: 'عند تحويل محادثة عميل إلى موظف',
    title: 'حُوّلت إليك محادثة',
    body: 'حوّل {{assignedBy}} إليك محادثة العميل {{customerName}}. تجدها في المحادثات.',
    variables: ['userName', 'assignedBy', 'customerName'],
    translations: {
      en: { title: 'A chat was transferred to you', body: '{{assignedBy}} transferred the chat with {{customerName}} to you. You will find it in Conversations.' },
      ur: { title: 'ایک چیٹ آپ کو منتقل کی گئی', body: '{{assignedBy}} نے کسٹمر {{customerName}} کی چیٹ آپ کو منتقل کی ہے۔ یہ آپ کو گفتگو میں ملے گی۔' },
    },
  },
  STAFF_COLLECTION_ASSIGNED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'إسناد تحصيل حجز إليك',
    trigger: 'عند إسناد تحصيل متبقي حجز إلى موظف (صفحة المتبقي والتحصيل)',
    title: 'أُسند إليك تحصيل الحجز {{bookingReference}}',
    body: 'أسند {{assignedBy}} إليك تحصيل متبقي الحجز {{bookingReference}} للعميل {{customerName}} ({{customerPhone}}): {{remainingAmount}}. {{assignNote}}',
    variables: ['userName', 'assignedBy', 'bookingReference', 'customerName', 'customerPhone', 'remainingAmount', 'assignNote'],
    translations: {
      en: { title: 'Collection of booking {{bookingReference}} was assigned to you', body: '{{assignedBy}} assigned you to collect the remaining {{remainingAmount}} of booking {{bookingReference}} for {{customerName}} ({{customerPhone}}). {{assignNote}}' },
      ur: { title: 'بکنگ {{bookingReference}} کی وصولی آپ کو سونپی گئی', body: '{{assignedBy}} نے {{customerName}} ({{customerPhone}}) کی بکنگ {{bookingReference}} کی بقایا رقم {{remainingAmount}} کی وصولی آپ کو سونپی ہے۔ {{assignNote}}' },
    },
  },
  STAFF_COLLECTION_UNASSIGNED: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'نقل تحصيل حجز منك',
    trigger: 'عند نقل تحصيل حجز كان مسندًا إليك إلى موظف آخر أو إلغاء الإسناد',
    title: 'لم يعد تحصيل الحجز {{bookingReference}} مسندًا إليك',
    body: 'نقل {{assignedBy}} تحصيل متبقي الحجز {{bookingReference}} للعميل {{customerName}} منك. {{assignNote}}',
    variables: ['userName', 'assignedBy', 'bookingReference', 'customerName', 'assignNote'],
    translations: {
      en: { title: 'Collection of booking {{bookingReference}} is no longer assigned to you', body: '{{assignedBy}} moved the collection of booking {{bookingReference}} for {{customerName}} away from you. {{assignNote}}' },
      ur: { title: 'بکنگ {{bookingReference}} کی وصولی اب آپ کے ذمے نہیں', body: '{{assignedBy}} نے {{customerName}} کی بکنگ {{bookingReference}} کی وصولی آپ سے منتقل کر دی ہے۔ {{assignNote}}' },
    },
  },
  COMPLAINT_ASSIGNED: {
    audience: 'STAFF',
    group: 'المحادثات',
    label: 'إسناد تذكرة دعم إليك',
    trigger: 'عند إسناد شكوى عميل (تذكرة دعم) إلى موظف',
    title: 'أُسندت إليك التذكرة {{complaintReference}}',
    body: 'أسند {{assignedBy}} إليك شكوى العميل {{customerName}} ({{complaintCategory}}). تجدها في «تذاكري» بصفحة الشكاوى.',
    variables: ['userName', 'assignedBy', 'customerName', 'complaintReference', 'complaintCategory'],
    translations: {
      en: { title: 'Ticket {{complaintReference}} was assigned to you', body: '{{assignedBy}} assigned the complaint from {{customerName}} to you. Find it under My tickets.' },
      ur: { title: 'ٹکٹ {{complaintReference}} آپ کو سونپا گیا', body: '{{assignedBy}} نے {{customerName}} کی شکایت آپ کو سونپی ہے۔' },
    },
  },
  COMPLAINT_CUSTOMER_REPLIED: {
    audience: 'STAFF',
    group: 'المحادثات',
    label: 'رد العميل على تذكرتك',
    trigger: 'عند رد العميل على شكوى مسندة إلى الموظف',
    title: 'رد العميل على التذكرة {{complaintReference}}',
    body: 'كتب {{customerName}} ردًا جديدًا على شكواه ({{complaintCategory}}). افتحها من «تذاكري».',
    variables: ['userName', 'customerName', 'complaintReference', 'complaintCategory'],
    translations: {
      en: { title: 'Customer replied on {{complaintReference}}', body: '{{customerName}} replied on their complaint. Open it from My tickets.' },
      ur: { title: 'گاہک نے {{complaintReference}} پر جواب دیا', body: '{{customerName}} نے اپنی شکایت پر جواب دیا ہے۔' },
    },
  },
  STAFF_COMPLAINT_CUSTOMER_REPLY: {
    audience: 'STAFF',
    group: 'المحادثات',
    label: 'رد عميل على شكوى لم يستلمها أحد',
    trigger: 'عند رد العميل على شكوى لم يستلمها موظف بعد (لمن يملك عرض شكاوى العملاء)',
    title: 'رد العميل على الشكوى {{complaintReference}}',
    body: 'كتب {{customerName}} ردًا جديدًا على شكواه ({{complaintCategory}}) ولم يستلمها أحد بعد. تجدها في «جديدة» بصفحة الشكاوى.',
    variables: ['userName', 'customerName', 'complaintReference', 'complaintCategory'],
    translations: {
      en: { title: 'Customer replied on {{complaintReference}}', body: '{{customerName}} replied on their complaint ({{complaintCategory}}) and nobody has taken it yet. Find it under New.' },
      ur: { title: 'گاہک نے {{complaintReference}} پر جواب دیا', body: '{{customerName}} نے اپنی شکایت ({{complaintCategory}}) پر جواب دیا ہے اور ابھی کسی نے اسے نہیں لیا۔' },
    },
  },
  STAFF_CHAT_MESSAGE: {
    audience: 'STAFF',
    group: 'المحادثات',
    label: 'رسالة جديدة من عميل',
    trigger: 'عند كتابة العميل في محادثة الدعم وليس فيها رسالة غير مقروءة (للموظف المسندة إليه، أو لكل من يرد على العملاء إن لم تُسند)',
    title: 'رسالة جديدة من {{customerName}}',
    body: '{{message}}',
    variables: ['userName', 'customerName', 'message'],
    translations: {
      en: { title: 'New message from {{customerName}}', body: '{{message}}' },
      ur: { title: '{{customerName}} کا نیا پیغام', body: '{{message}}' },
    },
  },
  CUSTODY_ISSUED: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'صرف عهدة',
    trigger: 'عند صرف عهدة لموظف من الصندوق',
    title: 'صُرفت لك عهدة',
    body: 'صُرفت لك العهدة {{custodyNumber}} بمبلغ {{amount}} من {{branchName}} لغرض: {{custodyPurpose}}.',
    variables: ['userName', 'custodyNumber', 'custodyPurpose', 'amount', 'branchName'],
    translations: {
      en: { title: 'Custody funds issued to you', body: 'Custody {{custodyNumber}} of {{amount}} has been issued to you from {{branchName}} for: {{custodyPurpose}}.' },
      ur: { title: 'آپ کو امانتی رقم جاری کی گئی', body: '{{branchName}} سے امانتی رقم {{custodyNumber}} بمبلغ {{amount}} آپ کو جاری کی گئی ہے، مقصد: {{custodyPurpose}}۔' },
    },
  },
  CUSTODY_SETTLED: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'تسوية عهدة',
    trigger: 'عند تسوية عهدة الموظف',
    title: 'تمت تسوية عهدتك',
    body: 'تمت تسوية العهدة {{custodyNumber}}: المصروف الفعلي {{spentAmount}} والمرتجع {{returnedAmount}}.',
    variables: ['userName', 'custodyNumber', 'custodyPurpose', 'amount', 'spentAmount', 'returnedAmount', 'branchName'],
    translations: {
      en: { title: 'Your custody has been settled', body: 'Custody {{custodyNumber}} has been settled: actual spending {{spentAmount}}, returned {{returnedAmount}}.' },
      ur: { title: 'آپ کی امانتی رقم کا تصفیہ ہو گیا', body: 'امانتی رقم {{custodyNumber}} کا تصفیہ ہو گیا: اصل خرچ {{spentAmount}} اور واپس شدہ {{returnedAmount}}۔' },
    },
  },
  CUSTODY_EXPENSE_VOIDED: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'إلغاء مصروف عهدة',
    trigger: 'عند إلغاء الإدارة مصروفًا سجّله صاحب العهدة',
    title: 'أُلغي مصروف من عهدتك',
    body: 'ألغت الإدارة مصروف {{amount}} من العهدة {{custodyNumber}}. السبب: {{voidReason}}.',
    variables: ['userName', 'custodyNumber', 'custodyPurpose', 'amount', 'voidReason'],
    translations: {
      en: { title: 'An expense was voided from your custody', body: 'Management voided an expense of {{amount}} from custody {{custodyNumber}}. Reason: {{voidReason}}.' },
      ur: { title: 'آپ کی امانتی رقم سے ایک خرچ منسوخ', body: 'انتظامیہ نے امانتی رقم {{custodyNumber}} سے {{amount}} کا خرچ منسوخ کر دیا۔ وجہ: {{voidReason}}۔' },
    },
  },
  CASH_CLOSING_DIFFERENCE: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'فرق عند إقفال الصندوق',
    trigger: 'عند إقفال صندوق يختلف نقده الفعلي عن المتوقع',
    title: 'فرق في إقفال الصندوق',
    body: 'أقفل {{senderName}} صندوق {{branchName}} ليوم {{businessDate}} بفرق {{differenceAmount}}.',
    variables: ['userName', 'senderName', 'branchName', 'businessDate', 'differenceAmount'],
    translations: {
      en: { title: 'Cash box closing difference', body: '{{senderName}} closed the {{branchName}} cash box for {{businessDate}} with a difference of {{differenceAmount}}.' },
      ur: { title: 'کیش باکس بند کرنے میں فرق', body: '{{senderName}} نے {{businessDate}} کے لیے {{branchName}} کا کیش باکس {{differenceAmount}} کے فرق کے ساتھ بند کیا۔' },
    },
  },
  CASH_OPENING_CHANGED: {
    audience: 'STAFF',
    group: 'الصندوق والعهد',
    label: 'افتتاح صندوق برصيد مختلف',
    trigger: 'عند فتح صندوق برصيد يختلف عن آخر إقفال',
    title: 'رصيد افتتاحي مختلف',
    body: 'فتح {{senderName}} صندوق {{branchName}} برصيد {{amount}} بينما آخر إقفال {{carriedAmount}}.',
    variables: ['userName', 'senderName', 'branchName', 'amount', 'carriedAmount'],
    translations: {
      en: { title: 'Different opening balance', body: '{{senderName}} opened the {{branchName}} cash box with {{amount}}, while the last closing was {{carriedAmount}}.' },
      ur: { title: 'مختلف ابتدائی بیلنس', body: '{{senderName}} نے {{branchName}} کا کیش باکس {{amount}} کے ساتھ کھولا، جبکہ آخری بندش {{carriedAmount}} پر ہوئی تھی۔' },
    },
  },
  REMITTANCE_SUBMITTED: {
    audience: 'STAFF',
    group: 'التوريدات والتصفية',
    label: 'توريد بانتظار تأكيد المالك',
    trigger: 'عند إنشاء توريد من صناديق فرع مقفلة',
    title: 'توريد {{remittanceNumber}} بانتظار تأكيدك',
    body: 'أرسل {{senderName}} توريدًا بمبلغ {{amount}} من {{branchName}} ({{remittanceMethod}}). أكّد استلامه من صفحة المالك.',
    variables: ['userName', 'senderName', 'branchName', 'remittanceNumber', 'remittanceMethod', 'amount'],
    translations: {
      en: { title: 'Remittance {{remittanceNumber}} awaits your confirmation', body: '{{senderName}} sent a remittance of {{amount}} from {{branchName}} ({{remittanceMethod}}). Confirm it from the owner page.' },
      ur: { title: 'ترسیل {{remittanceNumber}} آپ کی تصدیق کی منتظر', body: '{{senderName}} نے {{branchName}} سے {{amount}} کی ترسیل بھیجی ({{remittanceMethod}})۔ مالک کے صفحے سے اس کی تصدیق کریں۔' },
    },
  },
  REMITTANCE_REJECTED: {
    audience: 'STAFF',
    group: 'التوريدات والتصفية',
    label: 'المالك لم يستلم التوريد',
    trigger: 'عند إفادة المالك بعدم استلام توريد، لمن أنشأه ولمطابقي البنك',
    title: 'لم يُستلم التوريد {{remittanceNumber}}',
    body: 'أفاد {{senderName}} بعدم استلام التوريد {{remittanceNumber}} بمبلغ {{amount}} من {{branchName}}. السبب: {{rejectReason}}. يُحمَّل المبلغ على من أنشأه حتى يُبرَّر.',
    variables: ['userName', 'senderName', 'branchName', 'remittanceNumber', 'amount', 'rejectReason'],
    translations: {
      en: { title: 'Remittance {{remittanceNumber}} not received', body: '{{senderName}} reported not receiving remittance {{remittanceNumber}} of {{amount}} from {{branchName}}. Reason: {{rejectReason}}. It is charged to its creator until explained.' },
      ur: { title: 'ترسیل {{remittanceNumber}} موصول نہیں ہوئی', body: '{{senderName}} نے بتایا کہ {{branchName}} سے {{amount}} کی ترسیل {{remittanceNumber}} موصول نہیں ہوئی۔ وجہ: {{rejectReason}}۔ وضاحت تک یہ بنانے والے کے ذمے ہے۔' },
    },
  },
  REMITTANCE_DIFFERENCE: {
    audience: 'STAFF',
    group: 'التوريدات والتصفية',
    label: 'فرق بين المعلن والمستلم في توريد',
    trigger: 'عند تأكيد استلام أو مطابقة توريد بمبلغ يختلف عن المعلن',
    title: 'فرق في التوريد {{remittanceNumber}}',
    body: 'أُعلن في التوريد {{remittanceNumber}} من {{branchName}} مبلغ {{amount}} والمستلم يختلف بفرق {{differenceAmount}}. يُحمَّل الفرق على من أنشأه حتى يُبرَّر.',
    variables: ['userName', 'branchName', 'remittanceNumber', 'amount', 'differenceAmount'],
    translations: {
      en: { title: 'Difference in remittance {{remittanceNumber}}', body: 'Remittance {{remittanceNumber}} from {{branchName}} declared {{amount}}, and what was received differs by {{differenceAmount}}. It is charged to its creator until explained.' },
      ur: { title: 'ترسیل {{remittanceNumber}} میں فرق', body: '{{branchName}} سے ترسیل {{remittanceNumber}} میں {{amount}} بتایا گیا اور موصول رقم میں {{differenceAmount}} کا فرق ہے۔ وضاحت تک یہ بنانے والے کے ذمے ہے۔' },
    },
  },
  CASH_UNREMITTED_ALERT: {
    audience: 'STAFF',
    group: 'التوريدات والتصفية',
    label: 'نقد بقي في الصندوق دون توريد',
    trigger: 'عند إقفال صندوق وفيه نقد لم يُورَّد منذ أكثر من 3 أيام أو تجاوز 5,000 ر.س',
    title: 'نقد لم يُورَّد في {{branchName}}',
    body: 'في صناديق {{branchName}} المقفلة {{amount}} لم تُورَّد بعد، أقدمها من {{businessDate}}.',
    variables: ['userName', 'branchName', 'amount', 'businessDate'],
    translations: {
      en: { title: 'Cash not remitted at {{branchName}}', body: 'The closed cash boxes of {{branchName}} hold {{amount}} not yet remitted, the oldest from {{businessDate}}.' },
      ur: { title: '{{branchName}} میں غیر ترسیل شدہ نقد', body: '{{branchName}} کے بند کیش باکسز میں {{amount}} ابھی ترسیل نہیں ہوئے، سب سے پرانا {{businessDate}} کا ہے۔' },
    },
  },
  CITY_TRANSFER_SENT: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'توريد فرع بانتظار استلام صندوق المدينة',
    trigger: 'عند إرسال فرع توريدًا إلى صندوق مدينته، لأمناء صندوق المدينة ومديريها',
    title: 'توريد {{remittanceNumber}} بانتظار استلامك',
    body: 'أرسل {{senderName}} توريدًا بمبلغ {{amount}} من {{branchName}} إلى {{boxName}}. عُدّه وسجّل استلامه من صفحة صندوق المدينة.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'remittanceNumber', 'amount'],
    translations: {
      en: { title: 'Transfer {{remittanceNumber}} awaits your receipt', body: '{{senderName}} sent a transfer of {{amount}} from {{branchName}} to {{boxName}}. Count it and record its receipt from the city box page.' },
      ur: { title: 'ترسیل {{remittanceNumber}} آپ کی وصولی کی منتظر', body: '{{senderName}} نے {{branchName}} سے {{boxName}} کو {{amount}} کی ترسیل بھیجی۔ اسے گن کر شہر کے کیش باکس کے صفحے سے وصولی درج کریں۔' },
    },
  },
  CITY_TRANSFER_RECEIVED: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'استُلم التحويل كاملًا',
    trigger: 'عند استلام تحويل بالمبلغ المعلن نفسه، لمن أرسله',
    title: 'استُلم التحويل {{remittanceNumber}}',
    body: 'استلم {{senderName}} التحويل {{remittanceNumber}} بمبلغ {{amount}} في {{boxName}}.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'remittanceNumber', 'amount'],
    translations: {
      en: { title: 'Transfer {{remittanceNumber}} received', body: '{{senderName}} received transfer {{remittanceNumber}} of {{amount}} into {{boxName}}.' },
      ur: { title: 'ترسیل {{remittanceNumber}} وصول ہو گئی', body: '{{senderName}} نے {{amount}} کی ترسیل {{remittanceNumber}} {{boxName}} میں وصول کر لی۔' },
    },
  },
  CITY_TRANSFER_DIFFERENCE: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'فرق بين المعلن والمستلم في تحويل',
    trigger: 'عند استلام تحويل بمبلغ يختلف عن المعلن، لمن أرسله ولمن يتابع الصناديق',
    title: 'فرق في التحويل {{remittanceNumber}}',
    body: 'أُعلن في التحويل {{remittanceNumber}} من {{branchName}} مبلغ {{amount}} واستُلم {{receivedAmount}} بفرق {{differenceAmount}}. يُسجَّل العجز عهدة على المسؤول حتى يُبرَّر.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'remittanceNumber', 'amount', 'receivedAmount', 'differenceAmount'],
    translations: {
      en: { title: 'Difference in transfer {{remittanceNumber}}', body: 'Transfer {{remittanceNumber}} from {{branchName}} declared {{amount}} and {{receivedAmount}} was received, a difference of {{differenceAmount}}. A shortage is recorded as a custody on the person responsible until explained.' },
      ur: { title: 'ترسیل {{remittanceNumber}} میں فرق', body: '{{branchName}} سے ترسیل {{remittanceNumber}} میں {{amount}} بتایا گیا اور {{receivedAmount}} وصول ہوا، فرق {{differenceAmount}}۔ کمی وضاحت تک ذمہ دار پر تحویل کے طور پر درج ہوتی ہے۔' },
    },
  },
  CITY_FUNDING_SENT: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'تمويل من صندوق المدينة بانتظار استلام الفرع',
    trigger: 'عند إرسال صندوق المدينة تمويلًا لفرع، لمدير الفرع ومن يشغّل صندوقه',
    title: 'تمويل {{remittanceNumber}} بانتظار استلامك',
    body: 'أرسل {{senderName}} من {{boxName}} تمويلًا بمبلغ {{amount}} إلى {{branchName}}. عُدّه وسجّل استلامه من صفحة الصندوق.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'remittanceNumber', 'amount'],
    translations: {
      en: { title: 'Funding {{remittanceNumber}} awaits your receipt', body: '{{senderName}} sent funding of {{amount}} from {{boxName}} to {{branchName}}. Count it and record its receipt from the cash box page.' },
      ur: { title: 'فنڈنگ {{remittanceNumber}} آپ کی وصولی کی منتظر', body: '{{senderName}} نے {{boxName}} سے {{branchName}} کو {{amount}} کی فنڈنگ بھیجی۔ اسے گن کر کیش باکس کے صفحے سے وصولی درج کریں۔' },
    },
  },
  CITY_TRANSFER_SHORTAGE_UNCHARGED: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'عجز تحويل لم يُسجَّل عهدة',
    trigger: 'عند استلام تحويل ناقص ولا يوجد صندوق فرع تُسجَّل عليه عهدة العجز، لطاقم صندوق المدينة والمالك',
    title: 'عجز التحويل {{remittanceNumber}} لم يُحمَّل على أحد',
    body: 'استُلم التحويل {{remittanceNumber}} ({{branchName}}) ناقصًا {{differenceAmount}}، ولم تُسجَّل عهدة بالعجز لأنه لا يوجد صندوق فرع يحملها. تابعه يدويًا.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'remittanceNumber', 'amount', 'receivedAmount', 'differenceAmount'],
    translations: {
      en: { title: 'Shortage on transfer {{remittanceNumber}} not charged', body: 'Transfer {{remittanceNumber}} ({{branchName}}) was received short by {{differenceAmount}}, and no custody was recorded because no branch cash box can hold it. Follow it up manually.' },
      ur: { title: 'ترسیل {{remittanceNumber}} کی کمی کسی پر درج نہیں ہوئی', body: 'ترسیل {{remittanceNumber}} ({{branchName}}) {{differenceAmount}} کم وصول ہوئی، اور کوئی تحویل درج نہیں ہوئی کیونکہ کوئی برانچ کیش باکس اسے رکھنے کے لیے نہیں۔ دستی طور پر پیروی کریں۔' },
    },
  },
  EXPENSE_PENDING_APPROVAL: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'مصروف فوق حد الصرف بانتظار الاعتماد',
    trigger: 'عند تسجيل مصروف يتجاوز حد صرف الصندوق، لمن يعتمده (مدير المدينة أو المالك)',
    title: 'مصروف بانتظار اعتمادك من {{boxName}}',
    body: 'سجّل {{senderName}} مصروفًا بمبلغ {{amount}} من {{boxName}}: {{expenseDescription}}. يتجاوز حد الصرف ولا يُصرف حتى تعتمده.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'amount', 'expenseDescription'],
    translations: {
      en: { title: 'An expense from {{boxName}} awaits your approval', body: '{{senderName}} recorded an expense of {{amount}} from {{boxName}}: {{expenseDescription}}. It is above the spend limit and is not paid until you approve it.' },
      ur: { title: '{{boxName}} سے ایک خرچ آپ کی منظوری کا منتظر', body: '{{senderName}} نے {{boxName}} سے {{amount}} کا خرچ درج کیا: {{expenseDescription}}۔ یہ خرچ کی حد سے زیادہ ہے اور آپ کی منظوری تک ادا نہیں ہوگا۔' },
    },
  },
  EXPENSE_DECIDED: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'البت في مصروف فوق الحد',
    trigger: 'عند اعتماد مصروف فوق الحد أو رفضه، لمن سجّله',
    title: '{{decisionLabel}} مصروفك من {{boxName}}',
    body: '{{decisionLabel}} {{senderName}} مصروفك بمبلغ {{amount}} من {{boxName}}: {{expenseDescription}}.',
    variables: ['userName', 'senderName', 'branchName', 'cityName', 'boxName', 'amount', 'expenseDescription', 'decisionLabel'],
    translations: {
      en: { title: 'Your expense from {{boxName}}: {{decisionLabel}}', body: '{{senderName}} decided on your expense of {{amount}} from {{boxName}} ({{expenseDescription}}): {{decisionLabel}}.' },
      ur: { title: '{{boxName}} سے آپ کا خرچ: {{decisionLabel}}', body: '{{senderName}} نے {{boxName}} سے آپ کے {{amount}} کے خرچ ({{expenseDescription}}) پر فیصلہ کیا: {{decisionLabel}}۔' },
    },
  },
  BOX_OVER_CAP: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'صندوق تجاوز سقفه',
    trigger: 'عند تجاوز رصيد صندوق للسقف المحدد له',
    title: '{{boxName}} تجاوز سقفه',
    body: 'رصيد {{boxName}} الآن {{amount}} وسقفه {{capAmount}}. ورّد الزيادة إلى الصندوق الأعلى.',
    variables: ['userName', 'branchName', 'cityName', 'boxName', 'amount', 'capAmount'],
    translations: {
      en: { title: '{{boxName}} is over its cap', body: 'The balance of {{boxName}} is now {{amount}} and its cap is {{capAmount}}. Transfer the excess to the box above it.' },
      ur: { title: '{{boxName}} اپنی حد سے بڑھ گیا', body: '{{boxName}} کا بیلنس اب {{amount}} ہے اور اس کی حد {{capAmount}} ہے۔ زائد رقم اوپر والے کیش باکس کو بھیجیں۔' },
    },
  },
  CITY_CLOSING_READY: {
    audience: 'STAFF',
    group: 'صناديق المدن',
    label: 'تصفية مدينة بانتظار اعتماد المالك',
    trigger: 'عند اعتماد التصفية الشهرية لمدينة، للمالك',
    title: 'تصفية {{cityName}} لشهر {{monthName}} بانتظار اعتمادك',
    body: 'اعتمد {{senderName}} التصفية الشهرية لمدينة {{cityName}} عن {{monthName}}، والمستحق للمالك {{amount}}. راجعها واعتمدها لإقفال الشهر.',
    variables: ['userName', 'senderName', 'cityName', 'monthName', 'amount'],
    translations: {
      en: { title: 'The {{cityName}} closing for {{monthName}} awaits your approval', body: '{{senderName}} approved the monthly closing of {{cityName}} for {{monthName}}; {{amount}} is due to the owner. Review and approve it to lock the month.' },
      ur: { title: '{{cityName}} کی {{monthName}} کی تصفیہ آپ کی منظوری کی منتظر', body: '{{senderName}} نے {{cityName}} کی {{monthName}} کی ماہانہ تصفیہ منظور کی؛ مالک کو {{amount}} واجب الادا ہے۔ مہینہ بند کرنے کے لیے اسے دیکھ کر منظور کریں۔' },
    },
  },
  MONTH_SETTLEMENT_AWAITING_OWNER: {
    audience: 'STAFF',
    group: 'التوريدات والتصفية',
    label: 'تصفية شهر بانتظار اعتماد المالك',
    trigger: 'عند اعتماد المحاسب للتصفية الشهرية',
    title: 'تصفية {{monthName}} بانتظار اعتمادك',
    body: 'اعتمد {{senderName}} تصفية {{monthName}}. راجع كشف المالك واعتمدها نهائيًا ليُقفل الشهر.',
    variables: ['userName', 'senderName', 'monthName'],
    translations: {
      en: { title: '{{monthName}} settlement awaits your approval', body: '{{senderName}} approved the {{monthName}} settlement. Review the owner statement and give the final approval to close the month.' },
      ur: { title: '{{monthName}} کا تصفیہ آپ کی منظوری کا منتظر', body: '{{senderName}} نے {{monthName}} کا تصفیہ منظور کیا۔ مالک کا گوشوارہ دیکھ کر حتمی منظوری دیں تاکہ مہینہ بند ہو۔' },
    },
  },
  MONTH_SETTLEMENT_LOCKED: {
    audience: 'STAFF',
    group: 'التوريدات والتصفية',
    label: 'إقفال الشهر نهائيًا',
    trigger: 'عند اعتماد المالك النهائي للتصفية الشهرية',
    title: 'أُقفل شهر {{monthName}}',
    body: 'اعتمد {{senderName}} تصفية {{monthName}} نهائيًا وأُقفل الشهر. كشف المالك جاهز للتحميل PDF.',
    variables: ['userName', 'senderName', 'monthName'],
    translations: {
      en: { title: '{{monthName}} is closed', body: '{{senderName}} gave the final approval to the {{monthName}} settlement and the month is closed. The owner statement is ready to download as PDF.' },
      ur: { title: '{{monthName}} بند ہو گیا', body: '{{senderName}} نے {{monthName}} کے تصفیے کی حتمی منظوری دی اور مہینہ بند ہو گیا۔ مالک کا گوشوارہ PDF میں ڈاؤن لوڈ کے لیے تیار ہے۔' },
    },
  },
  TRIP_REMINDER_24H: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تذكير قبل الرحلة بـ24 ساعة',
    trigger: 'قبل انطلاق الرحلة بـ24 ساعة، مرة واحدة لكل حجز تم قبل ذلك',
    title: 'رحلتك غدًا',
    body: 'تذكير بحجزك {{bookingReference}}: تنطلق رحلة {{origin}} ← {{destination}} يوم {{departureDate}} الساعة {{departureTime}}. المقاعد: {{seats}}. نقطة التجمع {{boardingPoint}} الساعة {{boardingTime}}، وموقعها على الخريطة: {{boardingMapLink}} وجوال مشرف الرحلة: {{supervisorPhone}} نتمنى لكم رحلة مباركة.',
    variables: [...BOOKING, 'supervisorName', 'supervisorPhone', 'boardingMapLink'],
    expiresMinutes: 12 * 60,
    translations: {
      en: { title: 'Your trip is tomorrow', body: 'A reminder for your booking {{bookingReference}}: the trip {{origin}} → {{destination}} departs on {{departureDate}} at {{departureTime}}. Seats: {{seats}}. Meeting point: {{boardingPoint}} at {{boardingTime}}, on the map: {{boardingMapLink}} Trip supervisor phone: {{supervisorPhone}} Have a blessed trip.' },
      ur: { title: 'آپ کا سفر کل ہے', body: 'آپ کی بکنگ {{bookingReference}} کی یاد دہانی: {{origin}} ← {{destination}} کا سفر {{departureDate}} کو {{departureTime}} بجے روانہ ہوگا۔ سیٹیں: {{seats}}۔ جمع ہونے کا مقام {{boardingPoint}}، وقت {{boardingTime}}، نقشے پر: {{boardingMapLink}} سفر کے نگران کا نمبر: {{supervisorPhone}} آپ کا سفر مبارک ہو۔' },
    },
  },
  TRIP_REMINDER_2H: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'تذكير قبل الرحلة بساعتين',
    trigger: 'قبل انطلاق الرحلة بساعتين، مرة واحدة لكل حجز، ومعه رابط تتبع الحافلة للأهل',
    title: 'رحلتك بعد ساعتين',
    body: 'تنطلق رحلتك {{origin}} ← {{destination}} اليوم الساعة {{departureTime}}. المقاعد: {{seats}}. نقطة التجمع {{boardingPoint}} الساعة {{boardingTime}}، وموقعها: {{boardingMapLink}} مشرف الرحلة {{supervisorName}} وجواله: {{supervisorPhone}} ويمكن لأهلك متابعة الحافلة من هذا الرابط: {{trackingLink}} رحلة سعيدة.',
    variables: [...BOOKING, 'supervisorName', 'supervisorPhone', 'boardingMapLink', 'trackingLink'],
    expiresMinutes: 2 * 60,
    translations: {
      en: { title: 'Your trip is in two hours', body: 'Your trip {{origin}} → {{destination}} departs today at {{departureTime}}. Seats: {{seats}}. Meeting point: {{boardingPoint}} at {{boardingTime}}, location: {{boardingMapLink}} Trip supervisor {{supervisorName}}, phone: {{supervisorPhone}} Your family can follow the bus here: {{trackingLink}} Have a good trip.' },
      ur: { title: 'آپ کا سفر دو گھنٹے بعد ہے', body: 'آپ کا سفر {{origin}} ← {{destination}} آج {{departureTime}} بجے روانہ ہوگا۔ سیٹیں: {{seats}}۔ جمع ہونے کا مقام {{boardingPoint}}، وقت {{boardingTime}}، مقام: {{boardingMapLink}} سفر کے نگران {{supervisorName}}، نمبر: {{supervisorPhone}} آپ کے گھر والے اس لنک سے بس کو دیکھ سکتے ہیں: {{trackingLink}} سفر مبارک۔' },
    },
  },
  TRIP_RATING_REQUEST: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'طلب تقييم الرحلة',
    trigger: 'بعد وصول الرحلة، مرة واحدة لكل حجز صعد ركابه، ولرحلة العودة طلب مستقل',
    title: 'كيف كانت رحلتك؟',
    body: 'حمدًا لله على السلامة. نسعد بتقييمك لرحلة {{origin}} ← {{destination}} يوم {{departureDate}} من التطبيق، فرأيك يساعدنا على خدمتك بشكل أفضل.',
    variables: BOOKING,
    expiresMinutes: 24 * 60,
    translations: {
      en: { title: 'How was your trip?', body: 'Welcome back. We would love your rating of the trip {{origin}} → {{destination}} on {{departureDate}} in the app; your opinion helps us serve you better.' },
      ur: { title: 'آپ کا سفر کیسا رہا؟', body: 'بخیریت واپسی مبارک۔ ایپ میں {{departureDate}} کے {{origin}} ← {{destination}} سفر کی درجہ بندی کریں، آپ کی رائے ہمیں بہتر خدمت میں مدد دیتی ہے۔' },
    },
  },
  PAYMENT_INCOMPLETE: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'فشل الدفع أو حجز غير مكتمل',
    trigger: 'عند انتهاء مهلة المقاعد التي اختارها العميل دون إتمام الدفع',
    title: 'لم يكتمل حجزك',
    body: 'انتهت مهلة المقاعد التي اخترتها في رحلة {{origin}} ← {{destination}} يوم {{departureDate}} دون إتمام الدفع. يمكنك الحجز من جديد من التطبيق.',
    variables: TRIP,
    expiresMinutes: 2 * 60,
    translations: {
      en: { title: 'Your booking was not completed', body: 'The hold on the seats you chose for the trip {{origin}} → {{destination}} on {{departureDate}} has expired without payment. You can book again from the app.' },
      ur: { title: 'آپ کی بکنگ مکمل نہیں ہوئی', body: '{{departureDate}} کو {{origin}} ← {{destination}} کے سفر کے لیے آپ کی منتخب سیٹوں کی مہلت ادائیگی کے بغیر ختم ہو گئی۔ آپ ایپ سے دوبارہ بکنگ کر سکتے ہیں۔' },
    },
  },
  WAITLIST_OFFERED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'توفر مقاعد لعميل في قائمة الانتظار',
    trigger: 'عند تحرر مقاعد في رحلة مكتملة ووصول الدور إلى العميل في قائمة الانتظار',
    title: 'توفرت مقاعد في رحلتك',
    body: 'أبشر {{userName}}، توفر {{passengerCount}} مقعد في رحلة {{origin}} ← {{destination}} يوم {{departureDate}} الساعة {{departureTime}}، وحجزناها لك لمدة {{minutes}} دقيقة. أكمل الحجز من التطبيق قبل انتهاء المهلة، وبعدها تنتقل المقاعد لمن يليك في قائمة الانتظار.',
    variables: [...TRIP, 'seats', 'passengerCount', 'minutes'],
    expiresMinutes: 30,
    translations: {
      en: { title: 'Seats are available on your trip', body: 'Good news {{userName}}: {{passengerCount}} seat(s) opened up on the trip {{origin}} → {{destination}} on {{departureDate}} at {{departureTime}}, held for you for {{minutes}} minutes. Complete your booking in the app before then, or they pass to the next person on the waiting list.' },
      ur: { title: 'آپ کے سفر میں سیٹیں دستیاب ہیں', body: '{{userName}}، {{departureDate}} کو {{departureTime}} بجے {{origin}} ← {{destination}} کے سفر میں {{passengerCount}} سیٹیں دستیاب ہوئی ہیں جو {{minutes}} منٹ کے لیے آپ کے نام محفوظ ہیں۔ اس سے پہلے ایپ سے بکنگ مکمل کریں، ورنہ یہ انتظار کی فہرست میں اگلے شخص کو مل جائیں گی۔' },
    },
  },
  WAITLIST_EXPIRED: {
    audience: 'PASSENGER',
    group: 'الحجوزات',
    label: 'انتهاء مهلة مقاعد قائمة الانتظار',
    trigger: 'عند انتهاء مهلة المقاعد المعروضة على العميل من قائمة الانتظار دون إتمام الحجز',
    title: 'انتهت مهلة المقاعد المعروضة عليك',
    body: 'انتهت مهلة المقاعد التي عرضناها عليك في رحلة {{origin}} ← {{destination}} يوم {{departureDate}} دون إتمام الحجز، وانتقلت لمن يليك في قائمة الانتظار. يمكنك الانضمام للقائمة من جديد من التطبيق.',
    variables: TRIP,
    expiresMinutes: 2 * 60,
    translations: {
      en: { title: 'Your offered seats have expired', body: 'The seats offered to you on the trip {{origin}} → {{destination}} on {{departureDate}} expired without a booking and passed to the next person on the waiting list. You can join the list again from the app.' },
      ur: { title: 'پیش کردہ سیٹوں کی مہلت ختم ہو گئی', body: '{{departureDate}} کو {{origin}} ← {{destination}} کے سفر میں آپ کو پیش کردہ سیٹوں کی مہلت بکنگ کے بغیر ختم ہو گئی اور یہ انتظار کی فہرست میں اگلے شخص کو منتقل ہو گئیں۔ آپ ایپ سے دوبارہ فہرست میں شامل ہو سکتے ہیں۔' },
    },
  },
  CREW_DEPARTURE_REMINDER: {
    audience: 'PASSENGER',
    group: 'الرحلات (المشرف)',
    label: 'تذكير بموعد الانطلاق',
    trigger: 'يرسله مشرف الرحلة من التطبيق',
    title: 'تذكير بموعد الانطلاق',
    body: 'تذكير من دروب الهجرة: تنطلق رحلتكم من {{origin}} إلى {{destination}} يوم {{departureDate}} الساعة {{departureTime}}. نرجو الحضور قبل الموعد بـ30 دقيقة.',
    variables: BOOKING,
    crewManual: true,
    expiresMinutes: 6 * 60,
    translations: {
      en: { title: 'Departure time reminder', body: 'A reminder from Durob Al Hijra: your trip from {{origin}} to {{destination}} departs on {{departureDate}} at {{departureTime}}. Please arrive 30 minutes early.' },
      ur: { title: 'روانگی کے وقت کی یاد دہانی', body: 'دروب الہجرہ کی طرف سے یاد دہانی: {{origin}} سے {{destination}} کے لیے آپ کا سفر {{departureDate}} کو {{departureTime}} بجے روانہ ہوگا۔ براہ کرم وقت سے 30 منٹ پہلے پہنچیں۔' },
    },
  },
  CREW_DEPARTURE_CHANGE: {
    audience: 'PASSENGER',
    group: 'الرحلات (المشرف)',
    label: 'تغيير موعد الانطلاق',
    trigger: 'يرسله مشرف الرحلة من التطبيق ويكتب الموعد الجديد',
    title: 'تغير موعد الانطلاق',
    body: 'تحديث من دروب الهجرة: نود إحاطتكم بتعديل موعد انطلاق رحلة {{origin}} إلى {{destination}} ليكون {{newValue}}. شكرًا لتفهمكم.',
    variables: [...BOOKING, 'newValue'],
    crewManual: true,
    requires: ['newValue'],
    expiresMinutes: 6 * 60,
    translations: {
      en: { title: 'Departure time changed', body: 'An update from Durob Al Hijra: please note that the departure time of the trip from {{origin}} to {{destination}} has been changed to {{newValue}}. Thank you for your understanding.' },
      ur: { title: 'روانگی کا وقت تبدیل ہو گیا', body: 'دروب الہجرہ کی طرف سے اپ ڈیٹ: آپ کو مطلع کیا جاتا ہے کہ {{origin}} سے {{destination}} کے سفر کی روانگی کا وقت اب {{newValue}} ہے۔ آپ کے تعاون کا شکریہ۔' },
    },
  },
  CREW_POINT_CHANGE: {
    audience: 'PASSENGER',
    group: 'الرحلات (المشرف)',
    label: 'تغيير نقطة التجمع',
    trigger: 'يرسله مشرف الرحلة من التطبيق ويكتب الموقع الجديد',
    title: 'تغيرت نقطة التجمع',
    body: 'تحديث من دروب الهجرة: تغيرت نقطة التجمع لرحلة {{origin}} إلى {{destination}} لتصبح {{newValue}}. شكرًا لتفهمكم.',
    variables: [...BOOKING, 'newValue'],
    crewManual: true,
    requires: ['newValue'],
    expiresMinutes: 6 * 60,
    translations: {
      en: { title: 'Meeting point changed', body: 'An update from Durob Al Hijra: the meeting point for the trip from {{origin}} to {{destination}} has changed to {{newValue}}. Thank you for your understanding.' },
      ur: { title: 'جمع ہونے کا مقام تبدیل ہو گیا', body: 'دروب الہجرہ کی طرف سے اپ ڈیٹ: {{origin}} سے {{destination}} کے سفر کے لیے جمع ہونے کا مقام اب {{newValue}} ہے۔ آپ کے تعاون کا شکریہ۔' },
    },
  },
  CREW_MIQAT_REMINDER: {
    audience: 'PASSENGER',
    group: 'الرحلات (المشرف)',
    label: 'تذكير الإحرام قبل الميقات',
    trigger: 'يرسله مشرف الرحلة من التطبيق',
    title: 'تذكير الإحرام',
    body: 'تذكير من دروب الهجرة: سنصل بمشيئة الله إلى الميقات خلال ساعة تقريبًا. نرجو الاستعداد والتهيؤ للإحرام. تقبل الله طاعتكم.',
    variables: BOOKING,
    crewManual: true,
    expiresMinutes: 60,
    translations: {
      en: { title: 'Ihram reminder', body: 'A reminder from Durob Al Hijra: God willing, we will reach the Miqat in about an hour. Please get ready for Ihram. May Allah accept your worship.' },
      ur: { title: 'احرام کی یاد دہانی', body: 'دروب الہجرہ کی طرف سے یاد دہانی: ان شاء اللہ ہم تقریباً ایک گھنٹے میں میقات پہنچیں گے۔ براہ کرم احرام کی تیاری کر لیں۔ اللہ آپ کی عبادت قبول فرمائے۔' },
    },
  },
  STATION_APPROACHING: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'الحافلة تقترب من المحطة',
    trigger: 'تلقائيًا قبل وصول الحافلة إلى محطة الراكب، أو يدويًا من صفحة تنبيهات المحطات',
    title: 'الحافلة تقترب من محطتك',
    body: 'الحافلة في طريقها إلى محطة {{stopName}} {{etaText}}. نرجو التواجد الآن. رحلتكم إلى {{destination}}.',
    variables: [...BOOKING, 'stopName', 'etaText'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'Your bus is approaching', body: 'The bus is on its way to {{stopName}}. Please be at the stop now. Your trip to {{destination}}.' },
      ur: { title: 'بس آپ کے اسٹاپ کے قریب ہے', body: 'بس {{stopName}} کی طرف آ رہی ہے۔ براہ کرم ابھی اسٹاپ پر موجود رہیں۔ آپ کا سفر برائے {{destination}}۔' },
    },
  },
  STATION_ARRIVED: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'وصلت الحافلة (إرسال يدوي)',
    trigger: 'يدويًا من صفحة تنبيهات المحطات. الإرسال التلقائي عند الوصول هو «وصول الحافلة إلى نقطة المسافر»',
    title: 'وصلت الحافلة إلى المحطة',
    body: 'وصلت الحافلة إلى محطة {{stopName}}. توجه إليها بتذكرتك. رحلتكم إلى {{destination}}.',
    variables: [...BOOKING, 'stopName'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'The bus has arrived', body: 'The bus has arrived at {{stopName}}. Please board with your ticket. Your trip to {{destination}}.' },
      ur: { title: 'بس پہنچ گئی ہے', body: 'بس {{stopName}} پہنچ گئی ہے۔ اپنا ٹکٹ لے کر سوار ہوں۔ آپ کا سفر برائے {{destination}}۔' },
    },
  },
  STATION_LATE_REMINDER: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'تذكير من لم يصعد',
    trigger: 'تلقائيًا بعد وصول الحافلة إلى المحطة بدقائق، لمن لم يصعد من ركابها',
    title: 'الحافلة بانتظارك',
    body: 'الحافلة في محطة {{stopName}} ولم يُسجل صعودك بعد. نرجو الصعود الآن قبل المغادرة.',
    variables: [...BOOKING, 'stopName'],
    expiresMinutes: 15,
    translations: {
      en: { title: 'The bus is waiting for you', body: 'The bus is at {{stopName}} and you have not boarded yet. Please board now before it leaves.' },
      ur: { title: 'بس آپ کا انتظار کر رہی ہے', body: 'بس {{stopName}} پر ہے اور آپ ابھی سوار نہیں ہوئے۔ روانگی سے پہلے ابھی سوار ہوں۔' },
    },
  },
  STATION_DELAY: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'تأخر الحافلة',
    trigger: 'يدويًا من صفحة تنبيهات المحطات',
    title: 'تأخرت الحافلة',
    body: 'نعتذر، تأخر وصول الحافلة إلى محطة {{stopName}} نحو {{minutes}} دقيقة. رحلتكم إلى {{destination}}.',
    variables: [...BOOKING, 'stopName', 'minutes'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'The bus is delayed', body: 'Sorry, the bus will reach {{stopName}} about {{minutes}} minutes late. Your trip to {{destination}}.' },
      ur: { title: 'بس میں تاخیر ہے', body: 'معذرت، بس {{stopName}} پر تقریباً {{minutes}} منٹ تاخیر سے پہنچے گی۔ آپ کا سفر برائے {{destination}}۔' },
    },
  },
  STATION_LOCATION_CHANGED: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'تغيير موقع المحطة',
    trigger: 'يدويًا من صفحة تنبيهات المحطات، ويكتب الموظف الموقع الجديد',
    title: 'تغير موقع المحطة',
    body: 'تغير موقع محطة {{stopName}} إلى: {{newValue}}. رحلتكم إلى {{destination}}.',
    variables: [...BOOKING, 'stopName', 'newValue'],
    requires: ['newValue'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'Stop location changed', body: 'The location of {{stopName}} has changed to: {{newValue}}. Your trip to {{destination}}.' },
      ur: { title: 'اسٹاپ کی جگہ تبدیل ہو گئی', body: '{{stopName}} کی جگہ اب یہ ہے: {{newValue}}۔ آپ کا سفر برائے {{destination}}۔' },
    },
  },
  GATHERING_REMINDER: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'تذكير موعد التجمع',
    trigger: 'تلقائيًا قبل وقت نقطة تجمع الراكب، ويتكرر حتى موعدها حسب إعدادات الرحلة أو المسافر',
    title: 'اقترب موعد التجمع',
    body: 'موعد التجمع في {{stopName}} بعد نحو {{minutes}} دقيقة. نرجو الحضور قبل الموعد. رحلتكم إلى {{destination}}.',
    variables: [...BOOKING, 'stopName', 'minutes'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'Gathering time is near', body: 'Gathering at {{stopName}} is in about {{minutes}} minutes. Please arrive early. Your trip to {{destination}}.' },
      ur: { title: 'جمع ہونے کا وقت قریب ہے', body: '{{stopName}} پر جمع ہونے میں تقریباً {{minutes}} منٹ باقی ہیں۔ براہ کرم وقت سے پہلے پہنچیں۔ آپ کا سفر برائے {{destination}}۔' },
    },
  },
  STATION_MIQAT_REMINDER: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'تذكير الإحرام قبل الميقات',
    trigger: 'تلقائيًا قبل موعد الوصول إلى الميقات في جدول الرحلة',
    title: 'اقترب الميقات',
    body: 'نصل بمشيئة الله إلى {{stopName}} بعد نحو {{minutes}} دقيقة. نرجو الاستعداد والتهيؤ للإحرام. تقبل الله طاعتكم.',
    variables: [...BOOKING, 'stopName', 'minutes'],
    expiresMinutes: LIVE_ALERT_EXPIRES_MINUTES,
    translations: {
      en: { title: 'The Miqat is near', body: 'We will reach {{stopName}} in about {{minutes}} minutes, God willing. Please prepare for Ihram.' },
      ur: { title: 'میقات قریب ہے', body: 'ان شاء اللہ ہم تقریباً {{minutes}} منٹ میں {{stopName}} پہنچیں گے۔ براہ کرم احرام کی تیاری کریں۔' },
    },
  },
  STATION_DESTINATION_WELCOME: {
    audience: 'PASSENGER',
    group: 'تنبيهات المحطات',
    label: 'الوصول للوجهة ورقم الفندق',
    trigger: 'تلقائيًا عند تحديد الطاقم وصول الحافلة إلى وجهتها',
    title: 'حمدًا لله على السلامة',
    body: 'وصلت رحلتك إلى {{destination}}. فندقك {{hotelName}} والغرفة {{roomNumber}}. نتمنى لك إقامة مباركة.',
    variables: [...BOOKING, 'hotelName', 'roomNumber'],
    expiresMinutes: 2 * 60,
    translations: {
      en: { title: 'Welcome', body: 'Your trip has reached {{destination}}. Your hotel is {{hotelName}}, room {{roomNumber}}. Wishing you a blessed stay.' },
      ur: { title: 'خوش آمدید', body: 'آپ کا سفر {{destination}} پہنچ گیا ہے۔ آپ کا ہوٹل {{hotelName}} اور کمرہ {{roomNumber}} ہے۔ آپ کا قیام مبارک ہو۔' },
    },
  },
  CAMPAIGN_ANNOUNCEMENT: {
    audience: 'PASSENGER',
    group: 'الحملات والعروض',
    label: 'رسالة لمجموعة عملاء',
    trigger: 'قالب واتساب للرسائل المرسلة من صفحة العروض. نص الرسالة يكتبه المرسل',
    title: 'رسالة من دروب الهجرة',
    body: 'مرحبًا {{userName}}، لديك رسالة من دروب الهجرة: {{message}} شكرًا لاختيارك دروب الهجرة.',
    variables: ['userName', 'message'],
    requires: ['message'],
    campaign: true,
    expiresMinutes: 48 * 60,
    translations: {
      en: { title: 'A message from Durob Al Hijra', body: 'Hello {{userName}}, you have a message from Durob Al Hijra: {{message}} Thank you for choosing Durob Al Hijra.' },
      ur: { title: 'دروب الہجرہ کا پیغام', body: 'السلام علیکم {{userName}}، دروب الہجرہ کی طرف سے آپ کے لیے پیغام: {{message}} دروب الہجرہ کا انتخاب کرنے کا شکریہ۔' },
    },
  },
  CAMPAIGN_OFFER: {
    audience: 'PASSENGER',
    group: 'الحملات والعروض',
    label: 'رسالة مع كوبون',
    trigger: 'قالب واتساب للرسائل التي يُرفق بها كوبون. نص الرسالة يكتبه المرسل',
    title: 'عرض من دروب الهجرة',
    body: 'مرحبًا {{userName}}، {{message}} استخدم الكوبون {{couponCode}} عند الحجز من التطبيق.',
    variables: ['userName', 'message', 'couponCode'],
    requires: ['message', 'couponCode'],
    campaign: true,
    expiresMinutes: 48 * 60,
    translations: {
      en: { title: 'An offer from Durob Al Hijra', body: 'Hello {{userName}}, {{message}} Use coupon {{couponCode}} when booking in the app.' },
      ur: { title: 'دروب الہجرہ کی پیشکش', body: 'السلام علیکم {{userName}}، {{message}} ایپ سے بکنگ کرتے وقت کوپن {{couponCode}} استعمال کریں۔' },
    },
  },
  WEEKLY_REPORT: {
    audience: 'STAFF',
    group: 'التقارير',
    label: 'التقرير الأسبوعي',
    trigger: 'تلقائيًا كل يوم أحد صباحًا عن الأسبوع الماضي (الأحد إلى السبت)، لمن يملك صلاحية عرض التقارير',
    title: 'التقرير الأسبوعي',
    body: '{{message}}',
    variables: ['userName', 'message'],
    requires: ['message'],
    translations: {
      en: { title: 'Weekly report', body: '{{message}}' },
      ur: { title: 'ہفتہ وار رپورٹ', body: '{{message}}' },
    },
  },
  UNCOLLECTED_AWAITING_DECISION: {
    audience: 'STAFF',
    group: 'المكتب',
    label: 'مبالغ غير محصّلة بعد انتهاء الرحلة',
    trigger: 'تلقائيًا كل صباح، لمن يملك صلاحية قرار المبالغ غير المحصّلة، عن حجوزات فروعه التي انتهت رحلاتها وما زال عليها متبقٍ',
    title: 'مبالغ غير محصّلة تنتظر قرارك',
    body: '{{message}}',
    variables: ['userName', 'message'],
    requires: ['message'],
    translations: {
      en: { title: 'Uncollected balances await your decision', body: '{{message}}' },
      ur: { title: 'غیر وصول شدہ رقوم آپ کے فیصلے کی منتظر ہیں', body: '{{message}}' },
    },
  },
} satisfies Record<string, CatalogEntry>;

export type NotificationEvent = keyof typeof NOTIFICATION_CATALOG;
export type NotificationValues = Partial<Record<NotificationVariable, string | number | null | undefined>>;

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export const isNotificationEvent = (value: string): value is NotificationEvent => Object.prototype.hasOwnProperty.call(NOTIFICATION_CATALOG, value);

/**
 * What the team app (com.durobalhejra.staff) shows and pushes: the crew's own trips, radio, custody and personal HR
 * answers. Office work (new bookings, cancellations, cash, remittances, complaints, chats) stays in the panel.
 * Every CREW_ event belongs here; the others are named. A direct message from the management and a template test
 * are not catalog events but reach the team app too.
 */
const TEAM_APP_NAMED = new Set<string>([
  'MARKETER_CHAT_MESSAGE',
  'MARKETER_HOLD_OFFERED',
  'MARKETER_WITHDRAWAL_PAID',
  'MARKETER_WITHDRAWAL_REJECTED',
  'OFFICE_CREW_NOTICE',
  'TRIP_CHAT_PASSENGER_MESSAGE',
  'STAFF_RADIO_INVITE',
  'STAFF_RADIO_EMERGENCY',
  'STAFF_RADIO_ADDED',
  'CUSTODY_ISSUED',
  'CUSTODY_SETTLED',
  'CUSTODY_EXPENSE_VOIDED',
  'LEAVE_APPROVED',
  'LEAVE_REJECTED',
  'LEAVE_CHANGED',
  'ADVANCE_APPROVED',
  'ADVANCE_REJECTED',
  'ADVANCE_DISBURSED',
  'PAYSLIP_READY',
  'SALARY_PAID',
  'SALARY_ADJUSTMENT_ADDED',
  'STAFF_PENALTY_ISSUED',
  'BRANCH_ASSIGNED',
  'STAFF_MESSAGE',
  'TEMPLATE_TEST',
]);
export const isTeamAppEvent = (event: string) => event.startsWith('CREW_') || TEAM_APP_NAMED.has(event);
/** The same list spelled out, for a database filter. */
export const TEAM_APP_EVENTS = [...new Set([...Object.keys(NOTIFICATION_CATALOG), ...TEAM_APP_NAMED])].filter(isTeamAppEvent);

/** Internal to the company: the client asked that customers never see the trip number, in any channel. */
const STAFF_ONLY_VARIABLES: NotificationVariable[] = ['tripCode'];
const isForCustomers = (event: NotificationEvent) => NOTIFICATION_CATALOG[event].audience === 'PASSENGER';

/** The variables a template of this action may use; a customer's template never gets the staff-only ones. */
const variablesOf = (event: NotificationEvent): NotificationVariable[] => {
  const keys: NotificationVariable[] = NOTIFICATION_CATALOG[event].variables;
  return isForCustomers(event) ? keys.filter((key) => !STAFF_ONLY_VARIABLES.includes(key)) : keys;
};

export const describeVariables = (event: NotificationEvent) => variablesOf(event).map((key) => ({ key, ...VARIABLES[key] }));

// A label that only introduced the number goes with it ("رقم الرحلة {{tripCode}}."); elsewhere only the number goes ("رحلة {{tripCode}} إلى" reads "رحلة إلى").
const TRIP_CODE_PHRASE = /\s*(?:رقم الرحلة|Trip number|سفر نمبر)\s*\{\{\s*tripCode\s*\}\}\s*[.۔]?/gi;
const TRIP_CODE_PLACEHOLDER = /[ \t]*\{\{\s*tripCode\s*\}\}/g;

/**
 * The wording as a customer may receive it. Templates saved in the panel before the trip number was hidden
 * can still name it, so it is taken out wherever a customer's text is rendered or sent to WhatsApp for approval.
 */
export const customerWording = (event: NotificationEvent, text: string) =>
  isForCustomers(event) ? text.replace(TRIP_CODE_PHRASE, '').replace(TRIP_CODE_PLACEHOLDER, '') : text;

/** The values a customer's message may carry: the staff-only ones are dropped, so even an older WhatsApp template leaves them blank. */
export const customerValues = (event: NotificationEvent, values: NotificationValues): NotificationValues => {
  if (!isForCustomers(event)) return values;
  const kept = { ...values };
  for (const key of STAFF_ONLY_VARIABLES) delete kept[key];
  return kept;
};

/** renderTemplate for one action's message, keeping what its audience must not see out of it. */
export const renderNotification = (event: NotificationEvent, template: string, values: NotificationValues) =>
  renderTemplate(customerWording(event, template), customerValues(event, values));

/** One pass only, so a value that happens to contain {{...}} is never expanded again. */
export const renderTemplate = (template: string, values: NotificationValues) =>
  template
    .replace(PLACEHOLDER, (_, key: NotificationVariable) => {
      const value = values[key];
      if (value !== null && value !== undefined && value !== '') return String(value);
      return OPTIONAL_VARIABLES.includes(key) ? '' : '—';
    })
    .trim();

/** Returns what is wrong with a template, or null when it can be saved. */
export function findTemplateProblem(event: NotificationEvent, text: string): string | null {
  const allowed: string[] = variablesOf(event);
  for (const [, key] of text.matchAll(PLACEHOLDER)) {
    if (!allowed.includes(key)) return `المتغير {{${key}}} غير متاح لهذا الإشعار`;
  }
  const leftover = text.replace(PLACEHOLDER, '');
  if (leftover.includes('{{') || leftover.includes('}}')) return 'صيغة المتغير غير صحيحة، استخدم {{اسم_المتغير}}';
  return null;
}

const entryOf = (event: NotificationEvent): CatalogEntry => NOTIFICATION_CATALOG[event];

/** A template that lost what the sender fills in would send the same empty words to everyone. */
export function findMissingRequired(event: NotificationEvent, body: string): string | null {
  const used = [...body.matchAll(PLACEHOLDER)].map(([, key]) => key);
  const missing = (entryOf(event).requires ?? []).find((key) => !used.includes(key));
  return missing ? `يجب أن يبقى المتغير {{${missing}}} في نص هذا الإشعار` : null;
}

export const describeEntry = (event: NotificationEvent) => {
  const { crewManual, campaign, requires, expiresMinutes, translations } = entryOf(event);
  return { crewManual: !!crewManual, campaign: !!campaign, requires: requires ?? [], expiresMinutes: expiresMinutes ?? null, translations: translations ?? {} };
};

export const crewManualEvents = () => (Object.keys(NOTIFICATION_CATALOG) as NotificationEvent[]).filter((event) => entryOf(event).crewManual);

export const variableExample = (key: NotificationVariable) => VARIABLES[key].example;

/** WhatsApp numbers its variables, so the order they appear in is kept for filling them later. */
export function toWhatsAppBody(text: string) {
  const order: NotificationVariable[] = [];
  const body = text.replace(PLACEHOLDER, (_, key: NotificationVariable) => {
    order.push(key);
    return `{{${order.length}}}`;
  });
  return { body, order };
}

/** Meta's refusal only comes days later, so what it always refuses is caught here. */
export function findWhatsAppProblem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length > 1024) return 'نص قالب واتساب لا يتجاوز 1024 حرفًا';
  if (/^\{\{/.test(trimmed) || /\}\}[.،!؟]?$/.test(trimmed)) return 'واتساب لا يقبل نصًا يبدأ أو ينتهي بمتغير، أضف كلمات قبله أو بعده';
  if (/\}\}\s*\{\{/.test(trimmed)) return 'واتساب لا يقبل متغيرين متجاورين دون كلمات بينهما';
  return null;
}

/** WhatsApp refuses line breaks, tabs and long runs of spaces inside a variable, and an empty one. */
export const toWhatsAppParam = (value: unknown) => {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 900);
  return text || '—';
};
