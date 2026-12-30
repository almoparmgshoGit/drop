import { Prisma, Role } from '@prisma/client';

const NOTIFICATIONS_GROUP_TITLE = 'الإشعارات';

/** Everything a rank can be granted; the panel draws its checkboxes from this list. */
export const PERMISSION_GROUPS = [
  {
    title: 'لوحة المعلومات',
    items: [{ key: 'dashboard.view', label: 'عرض لوحة المعلومات والإحصائيات' }],
  },
  {
    title: 'الرحلات',
    items: [
      { key: 'trips.view', label: 'عرض الرحلات' },
      { key: 'trips.manage', label: 'إضافة وتعديل ونشر وإلغاء الرحلات، وإغلاق الحجز فيها وتأخير مواعيدها واستعادة الملغاة (من اللوحة وتطبيق الموظفين)' },
      { key: 'trips.delete', label: 'حذف الرحلات نهائيًا' },
      { key: 'trips.merge', label: 'دمج رحلة في رحلة أخرى (نقل ركابها إلى باص رحلة أخرى بنفس التاريخ والمسار) والتراجع عن الدمج حتى موعد الانطلاق' },
      { key: 'trips.start', label: 'تشغيل الرحلات من اللوحة وتطبيق الموظفين: بدء الرحلة وتحديد مكان الحافلة ووصولها وإيقافها واستئنافها والتراجع عن الوصول (بدونه لا تبدأ الرحلة إلا من تطبيق المشرف)' },
      { key: 'trips.crew', label: 'إسناد الباص والسائقين والمشرفين للرحلات من شاشة الحجز (دون تعديل باقي بيانات الرحلة)' },
    ],
  },
  {
    title: 'الحجوزات',
    items: [
      { key: 'bookings.view', label: 'البحث عن حجوزات فرعه وفتحها' },
      { key: 'bookings.list', label: 'عرض جدول الحجوزات وتصفحه وتصفيته (بدونها يصل للحجز بالبحث الدقيق فقط)' },
      { key: 'bookings.create', label: 'تسجيل الحجوزات والباقات من الفرع' },
      { key: 'bookings.price_override', label: 'تعديل سعر الحجز عند تسجيله' },
      { key: 'bookings.edit', label: 'تعديل الركاب والمقاعد ونقاط الصعود والملاحظات' },
      { key: 'bookings.rebook', label: 'تعديل الحجز كاملًا (الرحلة والنوع وعدد المسافرين والسعر) بدل إلغائه وحجزه من جديد' },
      { key: 'bookings.edit_requests', label: 'عرض طلبات تعديل الحجز التي يرسلها العملاء من الموقع والبت فيها (تنفيذ التعديل نفسه يحتاج تعديل الحجز كاملًا)' },
      { key: 'bookings.unboard', label: 'إلغاء تسجيل صعود راكب' },
      { key: 'bookings.cancel', label: 'إلغاء الحجز إداريًا' },
      { key: 'bookings.manage_records', label: 'إخفاء الحجوزات من تطبيق العميل وإظهارها' },
      { key: 'bookings.delete', label: 'حذف الحجوزات الملغاة نهائيًا' },
      { key: 'bookings.export', label: 'تصدير الحجوزات' },
      { key: 'data.print', label: 'طباعة بيانات العملاء والحجوزات: كشوف الركاب ونسخة الطاقم وكشف السكن للفندق وجدول الشهر وقوائم النزلاء وحجوزات المسوّق (بدونها لا يطبعها إلا المالك؛ فاتورة الحجز وتذكرته تُطبع كالمعتاد)' },
      { key: 'cancellations.review', label: 'رفض طلبات الإلغاء' },
      { key: 'cancellations.approve', label: 'قبول طلبات الإلغاء والاسترداد' },
    ],
  },
  {
    title: 'الكشوفات',
    items: [
      { key: 'manifests.view', label: 'عرض كشوفات الرحلات' },
      { key: 'manifests.inventory', label: 'عرض جرد الرحلة' },
    ],
  },
  {
    title: 'بلاغات الرحلات',
    items: [
      { key: 'reports.view', label: 'عرض بلاغات طاقم الرحلات وتفاصيلها ومرفقاتها' },
      { key: 'reports.manage', label: 'تغيير حالة البلاغات والرد على الطاقم' },
    ],
  },
  {
    title: 'شكاوى العملاء',
    items: [
      { key: 'complaints.view', label: 'عرض شكاوى العملاء من التطبيق وشكاوى الفنادق' },
      { key: 'complaints.manage', label: 'الرد على شكاوى العملاء والفنادق وإغلاقها وإعادة فتحها' },
      { key: 'complaints.assign', label: 'الإشراف على تذاكر الدعم: رؤية تذاكر كل الموظفين وإسنادها لأي موظف' },
    ],
  },
  {
    title: 'الفنادق والسكن',
    items: [
      { key: 'hotels.view', label: 'عرض الفنادق والتسكين والشكاوى' },
      { key: 'hotels.book', label: 'حجز الغرف وتسكين الركاب وتسجيل الشكاوى' },
      { key: 'hotels.rates', label: 'عرض أسعار التعاقد والتكاليف' },
      { key: 'hotels.accounts', label: 'تسجيل سداد مستحقات الفنادق وإلغاؤه' },
      { key: 'hotels.manage', label: 'إضافة الفنادق وتعديلها وإلغاء حجوزاتها وإغلاق الشكاوى وإخراج الغرف من الخدمة' },
      { key: 'hotels.delete', label: 'حذف الفنادق نهائيًا' },
    ],
  },
  {
    title: 'الحافلات والباقات',
    items: [
      { key: 'buses.view', label: 'عرض الباصات والسائقين' },
      { key: 'buses.manage', label: 'إدارة الباصات والسائقين' },
      { key: 'buses.rates', label: 'عرض أسعار الإيجار وكشوف حساب مكاتب الباصات' },
      { key: 'buses.accounts', label: 'إدارة عقود المكاتب ومصاريف الرحلات وسداد المستحقات' },
      { key: 'buses.delete', label: 'حذف الباصات وسجلات صيانتها ومكاتب الباصات نهائيًا' },
      { key: 'packages.view', label: 'عرض الباقات' },
      { key: 'packages.manage', label: 'إدارة الباقات والخدمات' },
      { key: 'packages.delete', label: 'حذف الباقات والخدمات نهائيًا' },
    ],
  },
  {
    title: 'حجز الباصات للشركات',
    items: [
      { key: 'charters.view', label: 'عرض حجوزات الباصات للشركات وكشوفاتها وطباعتها' },
      { key: 'charters.create', label: 'حجز باص كامل أو أكثر لشركة لعدد من الأيام، وتعديل الحجز (التحصيل يحتاج صلاحية تسجيل الدفعات)' },
      { key: 'charters.costs', label: 'عرض سعر إيجار الباص (الذهاب والعودة) وتعديله وعرض الربح في حجوزات الباصات' },
      { key: 'charters.cancel', label: 'إلغاء حجز الباصات وتحديد المبلغ المسترد للشركة' },
    ],
  },
  {
    title: 'الصندوق والعهد',
    items: [
      { key: 'cash.view', label: 'عرض الصندوق اليومي وسجل العهد' },
      { key: 'cash.operate', label: 'فتح الصندوق اليومي وإقفاله' },
      { key: 'custody.issue', label: 'صرف العهد من الصندوق' },
      { key: 'custody.settle', label: 'تسوية العهد بالفواتير والمرتجع' },
      { key: 'collections.view', label: 'عرض الحجوزات التي عليها متبقٍ وأرقام التحصيل' },
      { key: 'collections.collect', label: 'تسجيل دفعات التحصيل على الحجوزات' },
      { key: 'collections.assign', label: 'إسناد التحصيل لموظف' },
      { key: 'collections.uncollected_decide', label: 'قرار المبالغ غير المحصّلة بعد انتهاء الرحلة: خصم من راتب الموظف أو إعفاء' },
      { key: 'cash.self_receive', label: 'استلام تسليمه أو تحويله بنفسه: لمن يجمع بين الكاشير وأمين صندوق الفرع أو صندوق المدينة؛ يعدّ ما سلّمه هو ويستلمه، ويُسجَّل أنه المسلِّم والمستلم معًا' },
      { key: 'cash.trace', label: '«تتبع الأموال»: مراحل انتقال النقد من الكاشير إلى المالك، وتتبع حجز أو حركة، وحسابات الموظفين النقدية' },
      { key: 'cash.accountability', label: 'إجراءات حساب الموظف النقدي: خصم العجز من الراتب أو إعفاؤه، الجزاء، المطالبة بالتسليم، وإيقاف القبض النقدي ورفعه' },
    ],
  },
  {
    title: 'المدن وصناديقها',
    items: [
      { key: 'cities.view', label: 'عرض المدن وفروعها وصناديقها ضمن نطاقه' },
      { key: 'cities.manage', label: 'إدارة المدن: الإضافة والتعديل والإيقاف وتعيين مدراء وأمناء صناديقها وشروط الفرنشايز وعمولة البيع بين المدن' },
      { key: 'cities.all', label: 'الوصول إلى كل المدن (المالك والإدارة العامة)؛ بدونها فرعه فقط، أو مدينته فيما جُعل «مدينته»' },
      { key: 'city_box.view', label: 'عرض صندوق المدينة ورصيده وحركاته وتحويلاته' },
      { key: 'city_box.operate', label: 'تشغيل صندوق المدينة: استلام توريدات الفروع وعدّها، تمويل الفروع، الجرد، والتوريد للمالك أو البنك' },
      { key: 'city_box.expenses', label: 'تسجيل مصروفات صندوق المدينة (المصاريف المشتركة للمدينة)' },
      { key: 'cash.overview', label: 'شجرة كل الصناديق وأرصدتها الحية والتحويلات المعلقة والصناديق المتجاوزة للسقف' },
      { key: 'cash.reverse', label: 'تسجيل قيد عكسي على تحويل مستلَم مع ذكر السبب' },
      { key: 'expenses.approve_city', label: 'اعتماد مصروفات الفروع التي تتجاوز حد الصرف أو رفضها (مدير المدينة)' },
      { key: 'expenses.approve_owner', label: 'اعتماد مصروفات صناديق المدن التي تتجاوز الحد أو رفضها (المالك)' },
      { key: 'expense_settings.manage', label: '«إعدادات المصاريف والصناديق»: بنود المصاريف، حدود الصرف، سقوف الصناديق، ومن يعتمد فوق الحد' },
      { key: 'intercity.view', label: 'عرض المستحقات بين المدن من بيع رحلات مدينة أخرى' },
      { key: 'city_closing.view', label: 'عرض التصفية الشهرية للمدينة' },
      { key: 'city_closing.approve', label: 'اعتماد التصفية الشهرية للمدينة (الإقفال النهائي واعتماد التسويات بصلاحية المالك)' },
    ],
  },
  {
    title: 'الفروع',
    items: [
      { key: 'branches.view', label: 'عرض بيانات فرعه وموظفيه وأدائه' },
      { key: 'branches.staff', label: 'إدارة موظفي فرعه ورتبهم وصلاحياتهم' },
      { key: 'branches.manage', label: 'إضافة الفروع وتعديلها وإيقافها وتعيين مدرائها' },
      { key: 'branches.delete', label: 'حذف الفروع نهائيًا' },
    ],
  },
  {
    title: 'المدفوعات والاسترداد',
    items: [
      { key: 'payments.view', label: 'عرض المدفوعات الإلكترونية وتصديرها' },
      { key: 'refunds.execute', label: 'تأكيد تنفيذ الاستردادات إلى وسيلة الدفع الأصلية أو تحويلها إلى المحفظة' },
      { key: 'refunds.override_policy', label: 'استرداد مبلغ أعلى مما تحدده سياسة الإلغاء' },
      { key: 'bookings.compensate', label: 'تعويض العملاء عن التذاكر الموقوفة' },
    ],
  },
  {
    title: 'التقارير',
    items: [
      { key: 'analytics.view', label: 'عرض التقارير المالية والتشغيلية وإحصائيات التطبيق' },
      { key: 'analytics.export', label: 'تصدير وتنزيل التقارير والكشوف وطباعتها (Excel وPDF وCSV): التقارير وكشوف الحساب والتقفيل وأداء الفروع والمدفوعات والضريبة والمسوّقين والحضور وتصدير الحجوزات (لمنع تسرب التقارير؛ مدير النظام يملكها دائمًا)' },
    ],
  },
  {
    title: 'الفواتير وحساب الرحلات',
    items: [
      { key: 'invoices.view', label: 'عرض سجل الفواتير وطباعتها' },
      { key: 'tax.view', label: 'عرض التقرير الضريبي للشركة كلها وتصديره' },
      { key: 'trip_accounts.view', label: 'عرض حساب الرحلات وإيراداتها وتكاليفها' },
      { key: 'trip_accounts.manage', label: 'تسجيل مصاريف الرحلات وإلغاؤها وإدارة بنودها' },
      { key: 'trip_accounts.lock', label: 'المدير العام: قفل حساب الرحلة برقم سري وفكه وتحديد المسموح لهم وأرقامهم (يعمل بنطاق «مدينته» لرحلات مدينته أو لكل المدن؛ نطاق «فرعه» لا يتجاوز القفل)' },
    ],
  },
  {
    title: 'تقفيل الحسابات والمصروفات العامة',
    items: [
      { key: 'closings.view', label: 'عرض تقفيل الحسابات وطباعته (الرحلات والصندوق والإيجارات ورواتب الموظفين)' },
      { key: 'closings.approve', label: 'اعتماد تقفيل الحسابات وإلغاء اعتماده' },
      { key: 'expenses.view', label: 'عرض المصروفات العامة: إيجارات المقرات ومصاريف المكاتب' },
      { key: 'expenses.manage', label: 'تسجيل المصروفات العامة وإلغاؤها' },
    ],
  },
  {
    title: 'السندات والشركات والموردون',
    items: [
      { key: 'vouchers.view', label: 'عرض سجل سندات القبض والصرف وتفاصيلها وطباعتها' },
      { key: 'vouchers.create', label: 'إنشاء سندات القبض والصرف (الصرف فوق حد الموافقة ينتظر الاعتماد)' },
      { key: 'vouchers.approve', label: 'اعتماد سندات الصرف فوق حد الموافقة أو رفضها' },
      { key: 'vouchers.post', label: 'ترحيل السندات للمالية والمحاسبة (المكتب، الباصات، الفندق، أخرى)' },
      { key: 'vouchers.void', label: 'إلغاء السندات بقيد عكسي مع ذكر السبب' },
      { key: 'vouchers.design', label: 'تصميم السندات المطبوعة واعتماد التصميم الرسمي للطباعة' },
      { key: 'companies.view', label: 'عرض الشركات العملاء وفواتيرها وكشوف حساباتها' },
      { key: 'companies.manage', label: 'إضافة الشركات وتعديلها وإصدار فواتير الشركات وإلغاؤها' },
      { key: 'suppliers.manage', label: 'إضافة الموردين وتعديلهم وإيقافهم' },
      { key: 'supplier_requests.view', label: 'عرض الخطابات: طلبات استئجار الباصات وحجز الغرف وعروض الأسعار، وطباعتها' },
      { key: 'supplier_requests.manage', label: 'إنشاء الخطابات (طلبات الموردين وعروض الأسعار) وتعديلها وإرسالها وتسجيل تأكيد المورد أو قبول العميل وإلغاؤها' },
      { key: 'supplier_requests.design', label: 'تصميم الخطابات (عرض السعر وطلب استئجار الباصات وطلب حجز الغرف) وتفعيل التصميم المطبوع' },
      { key: 'print.design', label: 'تصميم الطباعة: شكل كل مستند مطبوع طولي وعرضي (الرأس والألوان والتوقيعات والأعمدة الافتراضية)' },
      { key: 'statements.design', label: 'تصميم كشوف حساب الموردين المطبوعة (كشف حساب الفندق وكشف حساب مكتب الباصات) وتفعيل التصميم المطبوع' },
    ],
  },
  {
    title: 'التصفية الشهرية والتوريدات والمصاريف الثابتة',
    items: [
      { key: 'remittances.view', label: 'عرض التحويلات والتوريدات (الفرع ↔ المدينة ↔ المالك والبنك)' },
      { key: 'remittances.create', label: 'إنشاء توريد من صناديق فرعه المقفلة إلى صندوق المدينة أو إيداعه في البنك، وسحبه قبل استلامه' },
      { key: 'remittances.match', label: 'مطابقة الإيداعات مع كشف البنك وتسجيل الفروقات وتبريرها' },
      { key: 'owner.confirm', label: 'المالك: تأكيد استلام التوريدات والاعتماد النهائي للتصفية وإقفال الشهر وإعادة فتح حساب رحلة رُحّل ربحها' },
      { key: 'performance.view', label: 'عرض أداء الفروع وكشف ربح كل فرع' },
      { key: 'periodic_report.manage', label: 'التقرير الدوري: إدخال بيانات ما قبل النظام وتعديلها وإلغاؤها، وتعديل حدود الأهداف' },
      { key: 'fixed_expenses.view', label: 'عرض المصاريف الثابتة وعقود الإيجار والمستحقات وسجل الدفعات' },
      { key: 'fixed_expenses.manage', label: 'إضافة المصاريف الثابتة وعقود الإيجار وتعديلها وإيقافها' },
      { key: 'fixed_expenses.pay', label: 'تسجيل دفعات المصاريف الثابتة وإلغاؤها بقيد عكسي' },
    ],
  },
  {
    title: 'العملاء والمحفظة',
    items: [
      { key: 'customers.view', label: 'البحث عن العملاء وفتح ملفاتهم' },
      { key: 'customers.list', label: 'عرض جدول العملاء وتصفحه وأرصدة المحافظ (بدونها يصل للعميل بالبحث الدقيق فقط)' },
      { key: 'customers.manage', label: 'تعديل بيانات العملاء' },
      { key: 'customers.delete', label: 'حذف حسابات العملاء نهائيًا' },
      { key: 'wallet.adjust', label: 'تعديل أرصدة المحافظ ضمن الحد اليومي' },
      { key: 'wallet.adjust_unlimited', label: 'تعديل أرصدة المحافظ فوق الحد اليومي' },
      { key: 'wallet.adjust_self', label: 'تعديل رصيد محفظته الشخصية' },
      { key: 'wallet.deposit_approve', label: 'اعتماد طلبات الإيداع في المحفظة ورفضها (لا يعتمد أحد طلبه بنفسه)' },
      { key: 'customers.block', label: 'حظر العملاء ورفع الحظر عنهم' },
    ],
  },
  {
    title: 'المسوّقون',
    items: [
      { key: 'marketers.view', label: 'عرض المسوّقين وحجوزاتهم وعمولاتهم، والرد على طلبات الحجز المؤقت (تثبيت المقاعد 15 دقيقة أو الاعتذار)، والموافقة على حجوزات المسوّقين أو رفضها' },
      { key: 'marketers.manage', label: 'إضافة المسوّقين (شركات وأفراد) وموظفي الشركات وتعديلهم وإيقافهم وإنشاء حساباتهم، وتعديل عقد العمولة وشرائحها' },
      { key: 'marketers.commissions', label: 'كشوف حساب المسوّقين وتقريرهم، وصرف عمولاتهم المستحقة وإلغاء الصرف (يُرحَّل مصروفًا عامًا، لا يخرج من صندوق)' },
      { key: 'marketers.request', label: 'المسوّق: الحجز من برنامج الكاشير وتطبيق الفريق بموافقة الكاشير (غير مدفوع، يحصّله الفرع)، وطلب تثبيت المقاعد، وعرض حجوزاته وعمولته' },
      { key: 'marketers.book_direct', label: 'المسوّق: حجز مؤكد مباشرة دون انتظار موافقة الكاشير (يُغيَّر لكل مسوّق من ملفه)' },
      { key: 'marketers.print', label: 'المسوّق: طباعة فاتورة حجوزاته وتذاكرها (يُغيَّر لكل مسوّق من ملفه)' },
      { key: 'marketers.collect', label: 'المسوّق: تحصيل النقد من عملائه في عهدته، وتسجيل تحويله البنكي للشركة (يُغيَّر لكل مسوّق من ملفه)' },
      { key: 'marketers.custody', label: 'عهد المسوّقين: عرض أرصدتهم، واستلام عهدهم نقدًا في صندوق الكاشير، واعتماد تحويلاتهم البنكية أو رفضها، وتسجيل تحويل عنهم' },
    ],
  },
  {
    title: 'الموقع الإلكتروني',
    items: [
      { key: 'website.faq', label: 'إدارة الأسئلة الشائعة في الموقع: إضافتها وتعديلها وترتيبها ونشرها' },
      { key: 'website.messages', label: 'عرض رسائل «تواصل معنا» من الموقع ومتابعتها' },
      { key: 'website.content', label: 'محتوى الموقع: «من نحن» والتراخيص و«خدماتنا» وصور الموقع الثابتة' },
      { key: 'website.settings', label: 'إعدادات الموقع: تشغيله وإيقافه، والحجز منه، والصفحات والقائمة والرئيسية وأسفل الموقع والتواصل والشعار ومحركات البحث' },
    ],
  },
  {
    title: 'المحادثات',
    items: [
      { key: 'chat.view', label: 'عرض محادثات العملاء ومن يستخدم التطبيق الآن' },
      { key: 'chat.reply', label: 'الرد على العملاء وبدء المحادثات وإغلاقها' },
    ],
  },
  {
    title: 'الولاء والعروض',
    items: [
      { key: 'loyalty.view', label: 'عرض برنامج الولاء ونقاط العملاء' },
      { key: 'loyalty.manage', label: 'إدارة برنامج الولاء وقواعده وقسائمه' },
      { key: 'loyalty.delete', label: 'حذف قواعد برنامج الولاء نهائيًا' },
      { key: 'loyalty.adjust', label: 'تعديل نقاط العملاء يدويًا ضمن الحد اليومي' },
      { key: 'loyalty.adjust_unlimited', label: 'تعديل نقاط العملاء فوق الحد اليومي' },
      { key: 'loyalty.adjust_self', label: 'تعديل نقاطه الشخصية' },
      { key: 'coupons.manage', label: 'إدارة الكوبونات' },
      { key: 'coupons.delete', label: 'حذف الكوبونات نهائيًا' },
      { key: 'offers.manage', label: 'إدارة العروض الترويجية التي تظهر عند فتح التطبيق' },
      { key: 'offers.delete', label: 'حذف العروض الترويجية نهائيًا' },
    ],
  },
  {
    title: 'الموظفون والنظام',
    items: [
      { key: 'employees.view', label: 'عرض الموظفين والوظائف والرتب' },
      { key: 'employees.manage', label: 'إدارة الموظفين والوظائف والرتب' },
      { key: 'employees.delete', label: 'حذف حسابات الموظفين والسائقين والرتب والوظائف نهائيًا' },
      { key: 'panel.users', label: 'إدارة مستخدمي لوحة التحكم وأدوارهم (من يدخل اللوحة وماذا يرى فيها)' },
      { key: 'employees.discipline', label: 'البت في طلبات تخلي الطاقم عن الرحلات وتسجيل الجزاءات على الموظفين' },
      { key: 'settings.manage', label: 'تعديل إعدادات النظام' },
      { key: 'integrations.manage', label: 'إدارة مفاتيح الخدمات الخارجية والتكاملات' },
      { key: 'audit.view', label: 'عرض سجل العمليات' },
      { key: 'system.reset', label: 'تصفير بيانات النظام وحذفها نهائيًا (بكلمة المرور)' },
    ],
  },
  {
    title: 'الموارد البشرية',
    items: [
      { key: 'hr.view', label: 'عرض الملفات الوظيفية للموظفين وإجازاتهم وسلفهم' },
      { key: 'hr.salaries', label: 'عرض الرواتب والبدلات والآيبان ومسيّرات الرواتب وقسائمها' },
      { key: 'hr.manage', label: 'تعديل الملف الوظيفي والعقد والراتب وإيقاف الموظف عن العمل' },
      { key: 'leaves.approve', label: 'البت في طلبات الإجازات وتسجيلها نيابة عن الموظف وقطعها' },
      { key: 'leaves.manage', label: 'إدارة أنواع الإجازات وتعديل الأرصدة يدويًا' },
      { key: 'attendance.view', label: 'عرض حضور الموظفين وانصرافهم ومواقع التسجيل وملخص الشهر' },
      { key: 'attendance.manage', label: 'تصحيح الحضور والانصراف بسبب، وإدارة الورديات وإسنادها للموظفين' },
      { key: 'advances.approve', label: 'البت في طلبات السلف وصرفها وتأجيل أقساطها واستلام سدادها' },
      { key: 'deductions.manage', label: 'تسجيل الخصومات والإضافات على الرواتب وإلغاؤها' },
      { key: 'payroll.prepare', label: 'إعداد مسيّر الرواتب وحسابه' },
      { key: 'payroll.approve', label: 'اعتماد مسيّر الرواتب ومخالصات نهاية الخدمة' },
      { key: 'payroll.pay', label: 'تسجيل صرف الرواتب والمخالصات وتصدير ملف البنك' },
      { key: 'settlements.manage', label: 'إعداد مخالصة نهاية الخدمة' },
      { key: 'hr.delete', label: 'حذف وثائق الموظفين وسجلات رواتبهم ومسودات مسيّرات الرواتب والمخالصات نهائيًا' },
    ],
  },
  {
    title: NOTIFICATIONS_GROUP_TITLE,
    items: [
      { key: 'notifications.manage', label: 'تعديل نصوص الإشعارات وتفعيلها' },
      { key: 'notifications.send', label: 'إرسال إشعارات لموظفي الأقسام التي يملك صلاحية فيها' },
      { key: 'notifications.log', label: 'عرض سجل إرسال واتساب وحالة التسليم' },
      { key: 'notifications.campaigns', label: 'إرسال الرسائل والعروض لمجموعات العملاء' },
      { key: 'notifications.delete', label: 'حذف مسودات الرسائل لمجموعات العملاء نهائيًا' },
      { key: 'notifications.campaigns_unlimited', label: 'إرسال حملة لعدد عملاء فوق الحد المحدد في الإعدادات' },
      { key: 'notifications.stations', label: 'عرض مسار الرحلات وإرسال تنبيهات المحطات يدويًا' },
    ],
  },
  {
    title: 'طاقم الرحلة (التطبيق)',
    items: [
      { key: 'crew.trips', label: 'عرض الرحلات المسندة إليه' },
      { key: 'crew.manifest', label: 'عرض كشف ركاب رحلاته' },
      { key: 'crew.board', label: 'مسح التذاكر وتسجيل الصعود' },
      { key: 'crew.track', label: 'بث موقع الحافلة' },
      { key: 'crew.status', label: 'تحديث حالة الرحلة وتحديد النقطة التي وصلت إليها الحافلة' },
      { key: 'crew.notify', label: 'إرسال إشعار لمسافري رحلاته' },
      { key: 'crew.custody', label: 'عرض عهده وتسجيل مصروفاتها وفواتيرها من التطبيق' },
      { key: 'crew.housing', label: 'تسكين مسافري رحلاته في الغرف من التطبيق' },
    ],
  },
  {
    title: 'اللاسلكي',
    items: [
      { key: 'radio.use', label: 'استخدام اللاسلكي في تطبيق الفريق وزر اللاسلكي العائم في اللوحة (قنوات الطوارئ والقنوات المتاحة لجميع مستخدميه، ومع صلاحيات تشغيل الرحلات: قناة أي رحلة من لوحة التشغيل)' },
      { key: 'radio.manage', label: 'إدارة قنوات اللاسلكي وأعضائها ودعواتها، وسماع كل القنوات وسجلها والتحدث فيها' },
      { key: 'alerts.send', label: 'إرسال البث العاجل لطواقم الرحلات ومتابعة من أكد استلامه وإعادة بثه (من اللوحة وتطبيق الفريق)' },
    ],
  },
] as const;

export type Permission = (typeof PERMISSION_GROUPS)[number]['items'][number]['key'];

/**
 * The programs an employee works in. Each has its own permissions: what a job, a rank or one employee is given in the
 * panel does not open the same thing in the cashier program or the team app. A key is stored as it is for the panel
 * and with the program's prefix for the others ("cashier:bookings.create", "team:crew.board").
 */
export const PROGRAMS = ['panel', 'cashier', 'team'] as const;
export type Program = (typeof PROGRAMS)[number];
export const PROGRAM_LABELS: Record<Program, string> = {
  panel: 'لوحة التحكم',
  cashier: 'برنامج الكاشير',
  team: 'تطبيق الفريق (المشرفون والسائقون)',
};
const PROGRAM_PREFIX: Record<Program, string> = { panel: '', cashier: 'cashier:', team: 'team:' };

/** A permission as stored for one program. */
export const scopedKey = (program: Program, key: string) => PROGRAM_PREFIX[program] + key;
/** The program a stored key belongs to, and the permission itself. */
export function splitScoped(stored: string): { program: Program; key: string } {
  const colon = stored.indexOf(':');
  if (colon < 0) return { program: 'panel', key: stored };
  const program = stored.slice(0, colon) as Program;
  return PROGRAMS.includes(program) ? { program, key: stored.slice(colon + 1) } : { program: 'panel', key: stored };
}
/** The same permissions in every program: for database lookups of "who holds X anywhere", and for keys given to all programs. */
export const inEveryProgram = (keys: readonly string[]) => keys.flatMap((key) => PROGRAMS.map((program) => scopedKey(program, key)));

/**
 * «فرعه / مدينته» (user decision 2026-12-13): every permission works on the employee's own branch only; one held at city
 * level («مدينته»: every branch of the employee's cities) is stored with this suffix after the stored key, e.g.
 * "cashier:bookings.view@city" or "collections.collect@city", in Rank.permissions, JobType.permissions and
 * User.extraPermissions. Holding "x@city" also means holding "x". revokedPermissions take a key away whatever its scope.
 */
export const CITY_SUFFIX = '@city';
export const isCityKey = (stored: string) => stored.endsWith(CITY_SUFFIX);
/** The stored key without its «مدينته» mark. */
export const stripCity = (stored: string) => (isCityKey(stored) ? stored.slice(0, -CITY_SUFFIX.length) : stored);
/** The stored key held at city level. */
export const cityKey = (stored: string) => stripCity(stored) + CITY_SUFFIX;
/** A stored key read apart: its program, the permission, and whether it is held at city level. */
export function splitStored(stored: string): { program: Program; key: string; city: boolean } {
  const { program, key } = splitScoped(stripCity(stored));
  return { program, key, city: isCityKey(stored) };
}

/**
 * The program a request came from: the header each client sends, or the cashier program's own origin. Unknown (an old
 * build that sends nothing): undefined, and the employee keeps what they hold in any program, as before the split.
 */
export function programOfRequest(req: { headers?: Record<string, string | string[] | undefined> } | undefined): Program | undefined {
  const raw = req?.headers?.['x-durob-app'];
  const named = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase();
  if (named && (PROGRAMS as readonly string[]).includes(named)) return named as Program;
  const origin = req?.headers?.origin;
  if ((Array.isArray(origin) ? origin[0] : origin) === 'app://cashier') return 'cashier';
  return undefined;
}

/**
 * What each program really has: its own screens, and the actions on them the server checks. Taken from each program's
 * code (the pages it opens, the buttons it shows, the requests it sends and what the server asks of them), not copied
 * from the panel. A new permission must be placed here too.
 *
 * The crew group only works in the team app; of the rest, the team app has only these screens and actions.
 */
const CREW_GROUP_TITLE = 'طاقم الرحلة (التطبيق)';
const TEAM_APP_KEYS = new Set<string>([
  // Operations board and trip running
  'trips.view', 'trips.manage', 'trips.start', 'trips.crew',
  // Crew reports
  'reports.view', 'reports.manage',
  // Marketers' seat-hold requests
  'marketers.view',
  // The marketer's own section (2026-12-15): booking, printing, collecting into their custody
  'marketers.request', 'marketers.book_direct', 'marketers.print', 'marketers.collect',
  // The cashier's section (2026-12-16): booking a trip, stay or package for a customer, with payment into their open box
  'bookings.create', 'collections.collect',
  // Crew withdrawal requests and penalties
  'employees.discipline',
  // Radio and urgent broadcast
  'radio.use', 'radio.manage', 'alerts.send',
]);
/**
 * The panel's screens and actions the cashier program does not have. Everything else the panel has is also in the
 * cashier (it carries the panel's screens), with the actions the server checks inside them: direct booking, printing
 * and collecting for marketers (who work in the cashier), every branch, exporting, wallet and points limits.
 */
const NOT_IN_CASHIER = new Set<string>([
  // Bookings: web edit requests, hiding from the app, deleting, export file
  'bookings.edit_requests', 'bookings.manage_records', 'bookings.delete', 'bookings.export',
  // Hotels and packages management
  'hotels.accounts', 'hotels.delete', 'packages.manage',
  // The cities and their boxes, branch→city transfers and branch view are used in the cashier too (user decision 2026-12-13):
  // a city treasurer can run the whole city box from the cashier program.
  // Branches management
  'branches.staff', 'branches.delete',
  // Reports, closings, branch performance, fixed expenses, statement designs
  'analytics.view', 'closings.view', 'closings.approve', 'statements.design', 'print.design',
  'performance.view', 'periodic_report.manage',
  'fixed_expenses.view', 'fixed_expenses.manage', 'fixed_expenses.pay',
  // Deleting and promotions
  'customers.delete', 'employees.delete', 'coupons.delete', 'offers.manage', 'offers.delete',
  // marketers.commissions IS in the cashier (user, 2026-12-16): «كشف حساب المسوّق» tab with payouts, and withdrawal requests.
  // Who enters the panel and their panel roles (user decision 2026-12-19)
  'panel.users',
  // Website, audit, system reset
  'website.faq', 'website.messages', 'website.content', 'website.settings', 'audit.view', 'system.reset',
  // HR and payroll (the cashier has only the employee's own HR page, which needs no permission)
  'hr.view', 'hr.salaries', 'hr.manage', 'leaves.approve', 'leaves.manage', 'attendance.view',
  'attendance.manage', 'advances.approve', 'deductions.manage', 'payroll.prepare', 'payroll.approve', 'payroll.pay',
  'settlements.manage', 'hr.delete',
]);
const programsOf = (groupTitle: string, key: string): Program[] => {
  if (groupTitle === CREW_GROUP_TITLE) return ['team'];
  return [
    'panel' as const,
    ...(NOT_IN_CASHIER.has(key) ? [] : ['cashier' as const]),
    ...(TEAM_APP_KEYS.has(key) ? ['team' as const] : []),
  ];
};

/** PERMISSION_GROUPS with the programs each permission is used in, so the jobs, ranks and employee screens show them program by program. */
export const PERMISSION_GROUPS_BY_APP = PERMISSION_GROUPS.map((group) => ({
  title: group.title as string,
  items: group.items.map((item) => ({ key: item.key as string, label: item.label as string, programs: programsOf(group.title, item.key) })),
}));

/** The ready-made cashier job: what a counter employee needs in the cashier program, edited like any job from the jobs screen. */
export const CASHIER_JOB_ID = 'job-cashier';

/** The jobs whose permissions an employee marked as a supervisor or a driver takes, whatever their own job. */
export const SUPERVISOR_JOB_ID = 'job-supervisor';
export const DRIVER_JOB_ID = 'job-driver';
/** The job every marketer's sign-in is put in. */
export const MARKETER_JOB_ID = 'job-marketer';
export const MARKETER_RANK_ID = 'rank-marketer';

/** Used until the supervisor and driver jobs are read from the database (and if they were deleted). */
export const SUPERVISOR_CREW_PERMISSIONS: Permission[] = ['crew.trips', 'crew.manifest', 'crew.board', 'crew.track', 'crew.status', 'crew.notify', 'crew.custody', 'crew.housing', 'radio.use'];
export const DRIVER_CREW_PERMISSIONS: Permission[] = ['crew.trips', 'crew.manifest', 'crew.board', 'crew.track', 'crew.status', 'crew.custody', 'radio.use'];

/**
 * What the supervisor and driver jobs hold, kept in memory so permissionsOf stays synchronous. The ranks module loads it
 * at start, after every job edit, and every minute (another server instance may have changed it).
 */
const crewJobPermissions = { supervisor: inEveryProgram(SUPERVISOR_CREW_PERMISSIONS), driver: inEveryProgram(DRIVER_CREW_PERMISSIONS) };
export function setCrewJobPermissions(next: { supervisor?: string[] | null; driver?: string[] | null }) {
  if (next.supervisor) crewJobPermissions.supervisor = next.supervisor;
  if (next.driver) crewJobPermissions.driver = next.driver;
}

/** What to select on each of a user's ranks for permissionsOf: the rank's own permissions, its crew marks and its job's permissions. */
export const RANK_FIELDS = { permissions: true, canSupervise: true, canDrive: true, panel: true, job: { select: { permissions: true } } } as const;

/**
 * «مستخدمو لوحة التحكم» (user decision 2026-12-19): the panel is entered only by the people given a panel role there,
 * and an employee's ranks, jobs, crew marks and personal grants work the cashier program and the team app only.
 * A panel role is a Rank with panel = true in this job, held as an additional rank (UserRank); it holds panel keys only.
 */
export const PANEL_JOB_ID = 'job-panel';
/** Kept for older callers: the same as RANK_FIELDS. */
export const RANK_PERMISSIONS_SELECT = RANK_FIELDS;
/** The additional ranks (UserRank) of a user, as permissionsOf reads them. */
export const EXTRA_RANKS_SELECT = { select: { rank: { select: RANK_FIELDS } } } as const;
/** Everything permissionsOf needs from a user: their role, personal grants, the primary rank and the additional ranks. */
export const PERMISSION_USER_SELECT = {
  role: true,
  extraPermissions: true,
  revokedPermissions: true,
  canSupervise: true,
  canDrive: true,
  rank: { select: RANK_FIELDS },
  extraRanks: EXTRA_RANKS_SELECT,
} as const;

/**
 * A database pre-filter for staff who may hold any of these permissions: admins, and staff whose primary or additional
 * ranks (or their jobs), or personal grants, include one. Revocations are not seen here, so filter with permissionsOf after.
 */
export function holdsPermissionWhere(wanted: string[]): Prisma.UserWhereInput {
  // Held in any program: stored as is for the panel and with each program's prefix for the others.
  // At either level («فرعه» or «مدينته»).
  const permissions = inEveryProgram(wanted).flatMap((key) => [key, cityKey(key)]);
  return {
    OR: [
      { role: 'ADMIN' },
      {
        role: { not: 'PASSENGER' },
        OR: [
          { rank: { permissions: { hasSome: permissions } } },
          { rank: { job: { permissions: { hasSome: permissions } } } },
          { extraRanks: { some: { rank: { permissions: { hasSome: permissions } } } } },
          { extraRanks: { some: { rank: { job: { permissions: { hasSome: permissions } } } } } },
          { extraPermissions: { hasSome: permissions } },
        ],
      },
    ],
  };
}

export const ALL_PERMISSIONS = PERMISSION_GROUPS.flatMap((group) => group.items.map((item) => item.key)) as Permission[];
/** Every key a job, a rank or an employee can be given: each permission once per program. */
export const ALL_SCOPED_PERMISSIONS = inEveryProgram(ALL_PERMISSIONS);
/** Every key that may be stored on a job, a rank or an employee: each scoped key at branch level and at city level («@city»). */
export const ALL_STORABLE_PERMISSIONS = ALL_SCOPED_PERMISSIONS.flatMap((key) => [key, cityKey(key)]);

/** Holding the right to send must not itself make someone a member of a section, so the notifications group is not one. */
export const NOTIFICATION_SECTIONS = PERMISSION_GROUPS.filter((group) => group.title !== NOTIFICATIONS_GROUP_TITLE).map((group) => ({
  title: group.title as string,
  permissions: group.items.map((item) => item.key as string),
}));

/**
 * Admins hold everything, so a new permission can never lock the owner out. Anyone else holds their job's and their rank's
 * permissions, adjusted by what was added or removed for them personally; a staff account without a rank holds only what was added.
 */
type RankPermissions = { permissions: string[]; canSupervise?: boolean; canDrive?: boolean; panel?: boolean; job?: { permissions: string[] } | null };

/** A stored key that works in the panel (no program prefix). */
const isPanelKey = (stored: string) => splitScoped(stripCity(stored)).program === 'panel';

/** Whether this account may enter the control panel: an admin, or someone given a panel role. */
export function hasPanelAccess(user: { role: Role | string; extraRanks?: { rank: { panel?: boolean } | null }[] | null }) {
  return user.role === 'ADMIN' || (user.role !== 'PASSENGER' && !!user.extraRanks?.some((held) => held.rank?.panel));
}

type PermissionHolder = {
  role: Role | string;
  rank?: RankPermissions | null;
  /** Additional ranks: their permissions (and their jobs') add to the primary rank's. */
  extraRanks?: { rank: RankPermissions | null }[] | null;
  extraPermissions?: string[];
  revokedPermissions?: string[];
  canSupervise?: boolean;
  canDrive?: boolean;
};

/**
 * Each program has its own permissions. With a program: what the employee holds in it. Without one: what they hold in
 * any program (for "who can do X" lookups, and for a client build that does not say which program it is).
 * Plain keys, whatever their scope («فرعه / مدينته»): see cityPermissionsOf for the ones held at city level.
 */
export function permissionsOf(user: PermissionHolder, program?: Program): string[] {
  if (user.role === 'ADMIN') return ALL_PERMISSIONS;
  if (user.role === 'PASSENGER') return [];
  const keys = scopedPermissionsOf(user).map(splitStored).filter((entry) => !program || entry.program === program).map((entry) => entry.key);
  return [...new Set(keys)];
}

/**
 * The permissions an employee holds at city level («مدينته»), as plain keys, in a program (any program without one).
 * Several ranks, a job and personal additions add up: held at city level by any of them wins over branch level.
 * An admin holds everything everywhere.
 */
export function cityPermissionsOf(user: PermissionHolder, program?: Program): string[] {
  if (user.role === 'ADMIN') return ALL_PERMISSIONS;
  if (user.role === 'PASSENGER') return [];
  const keys = scopedPermissionsOf(user)
    .map(splitStored)
    .filter((entry) => entry.city && (!program || entry.program === program))
    .map((entry) => entry.key);
  return [...new Set(keys)];
}

/**
 * Nobody hands out, or takes over an account holding, access beyond their own: every key (of any program) must be a
 * permission the actor holds in one program or another. A key given at city level ("x@city") also needs the actor to
 * hold it at city level, or to reach every city (an admin, cities.all).
 */
export function holdsEvery(
  actor: { permissions: string[]; allPermissions?: string[]; role?: string | null; cityIds?: string[] | null; allCityPermissions?: string[] },
  keys: readonly string[],
) {
  const held = actor.allPermissions ?? actor.permissions;
  const everyCity = actor.role === 'ADMIN' || actor.cityIds === null || held.includes('cities.all');
  return keys.every((stored) => {
    const { key, city } = splitStored(stored);
    if (!held.includes(key)) return false;
    return !city || everyCity || (actor.allCityPermissions ?? []).includes(key);
  });
}

/**
 * What an employee holds, as stored: each key with its program's prefix ("cashier:…", "team:…", or none for the panel),
 * and "@city" after it when held at city level (a key held at both levels is listed once, at city level).
 */
export function scopedPermissionsOf(user: PermissionHolder): string[] {
  if (user.role === 'ADMIN') return ALL_SCOPED_PERMISSIONS;
  if (user.role === 'PASSENGER') return [];
  // A removal takes the key away whatever its scope.
  const revoked = new Set((user.revokedPermissions ?? []).map(stripCity));
  const ranks = [user.rank, ...(user.extraRanks ?? []).map((held) => held.rank)].filter((rank): rank is RankPermissions => !!rank);
  // An employee marked as a supervisor or a driver works their trips from the crew app, whatever their rank.
  // Marked on the account, or by any of their ranks set to be put on trips.
  const supervises = user.canSupervise || ranks.some((rank) => !!rank.canSupervise);
  const drives = user.canDrive || ranks.some((rank) => !!rank.canDrive);
  const crew = [...(supervises ? crewJobPermissions.supervisor : []), ...(drives ? crewJobPermissions.driver : [])];
  // The panel's keys come from panel roles only; ranks, jobs, crew marks and personal grants give the other programs.
  const fromPanelRoles = ranks.filter((rank) => rank.panel).flatMap((rank) => rank.permissions).filter(isPanelKey);
  const fromRanks = ranks.filter((rank) => !rank.panel).flatMap((rank) => [...(rank.job?.permissions ?? []), ...rank.permissions]);
  const others = [...fromRanks, ...crew, ...(user.extraPermissions ?? [])].filter((permission) => !isPanelKey(permission));
  const all = [...new Set([...fromPanelRoles, ...others])].filter((permission) => !revoked.has(stripCity(permission)));
  const atCity = new Set(all.filter(isCityKey).map(stripCity));
  return [...new Set(all.map((permission) => (atCity.has(stripCity(permission)) ? cityKey(permission) : permission)))];
}
