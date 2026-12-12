import { Role } from '@prisma/client';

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
      { key: 'trips.start', label: 'تشغيل الرحلات من اللوحة وتطبيق الموظفين: بدء الرحلة وتحديد مكان الحافلة ووصولها وإيقافها واستئنافها والتراجع عن الوصول (بدونه لا تبدأ الرحلة إلا من تطبيق المشرف)' },
      { key: 'trips.crew', label: 'إسناد الباص والسائقين والمشرفين للرحلات من شاشة الحجز (دون تعديل باقي بيانات الرحلة)' },
    ],
  },
  {
    title: 'الحجوزات',
    items: [
      { key: 'bookings.view', label: 'البحث عن حجوزات فرعه وفتحها' },
      { key: 'bookings.list', label: 'عرض جدول الحجوزات وتصفحه وتصفيته (بدونها يصل للحجز بالبحث الدقيق فقط)' },
      { key: 'bookings.all_branches', label: 'عرض حجوزات كل الفروع وحجوزات التطبيق' },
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
    title: 'الصندوق والعهد',
    items: [
      { key: 'cash.view', label: 'عرض الصندوق اليومي وسجل العهد' },
      { key: 'cash.operate', label: 'فتح الصندوق اليومي وإقفاله' },
      { key: 'custody.issue', label: 'صرف العهد من الصندوق' },
      { key: 'custody.settle', label: 'تسوية العهد بالفواتير والمرتجع' },
      { key: 'collections.view', label: 'عرض الحجوزات التي عليها متبقٍ وأرقام التحصيل' },
      { key: 'collections.collect', label: 'تسجيل دفعات التحصيل على الحجوزات' },
      { key: 'collections.assign', label: 'إسناد التحصيل لموظف' },
      { key: 'cash.all_branches', label: 'الوصول إلى صناديق وتحصيلات وفواتير كل الفروع واستلام تنبيهات فروقات الصندوق' },
    ],
  },
  {
    title: 'الفروع',
    items: [
      { key: 'branches.view', label: 'عرض بيانات فرعه وموظفيه وأدائه' },
      { key: 'branches.all', label: 'عرض كل الفروع وأدائها' },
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
      { key: 'finance.all_branches', label: 'التقارير والحسابات المالية لكل الفروع: التقارير وتقفيل الحسابات والتصفية وأداء الفروع والمصروفات العامة والثابتة والمدفوعات والإلغاءات والشركات والخطابات (بدونها فرعه فقط)' },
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
      { key: 'vouchers.all_branches', label: 'سندات كل الفروع والإدارة العامة (بدونها سندات فرعه فقط)' },
      { key: 'vouchers.design', label: 'تصميم السندات المطبوعة واعتماد التصميم الرسمي للطباعة' },
      { key: 'companies.view', label: 'عرض الشركات العملاء وفواتيرها وكشوف حساباتها' },
      { key: 'companies.manage', label: 'إضافة الشركات وتعديلها وإصدار فواتير الشركات وإلغاؤها' },
      { key: 'suppliers.manage', label: 'إضافة الموردين وتعديلهم وإيقافهم' },
      { key: 'supplier_requests.view', label: 'عرض الخطابات: طلبات استئجار الباصات وحجز الغرف وعروض الأسعار، وطباعتها' },
      { key: 'supplier_requests.manage', label: 'إنشاء الخطابات (طلبات الموردين وعروض الأسعار) وتعديلها وإرسالها وتسجيل تأكيد المورد أو قبول العميل وإلغاؤها' },
      { key: 'supplier_requests.design', label: 'تصميم الخطابات (عرض السعر وطلب استئجار الباصات وطلب حجز الغرف) وتفعيل التصميم المطبوع' },
      { key: 'statements.design', label: 'تصميم كشوف حساب الموردين المطبوعة (كشف حساب الفندق وكشف حساب مكتب الباصات) وتفعيل التصميم المطبوع' },
    ],
  },
  {
    title: 'التصفية الشهرية والتوريدات والمصاريف الثابتة',
    items: [
      { key: 'remittances.view', label: 'عرض التوريدات من صناديق الفروع إلى المالك أو البنك' },
      { key: 'remittances.create', label: 'إنشاء توريد من صناديق فرعه المقفلة وسحبه قبل تأكيده' },
      { key: 'remittances.match', label: 'مطابقة الإيداعات مع كشف البنك وتسجيل الفروقات وتبريرها' },
      { key: 'owner.confirm', label: 'المالك: تأكيد استلام التوريدات والاعتماد النهائي للتصفية وإقفال الشهر وإعادة فتح حساب رحلة رُحّل ربحها' },
      { key: 'performance.view', label: 'عرض أداء الفروع وكشف ربح كل فرع' },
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
      { key: 'customers.block', label: 'حظر العملاء ورفع الحظر عنهم' },
    ],
  },
  {
    title: 'المسوّقون',
    items: [
      { key: 'marketers.view', label: 'عرض المسوّقين وحجوزاتهم وعمولاتهم، والرد على طلبات الحجز المؤقت (تثبيت المقاعد 15 دقيقة أو الاعتذار)، والموافقة على حجوزات المسوّقين أو رفضها' },
      { key: 'marketers.manage', label: 'إضافة المسوّقين (شركات وأفراد) وموظفي الشركات وتعديلهم وإيقافهم وإنشاء حساباتهم، وتعديل عقد العمولة وشرائحها' },
      { key: 'marketers.commissions', label: 'كشوف حساب المسوّقين وتقريرهم، وصرف عمولاتهم المستحقة وإلغاء الصرف (يُرحَّل مصروفًا عامًا، لا يخرج من صندوق)' },
      { key: 'marketers.request', label: 'المسوّق: الحجز من برنامج الكاشير بموافقة الكاشير (غير مدفوع، يحصّله الفرع)، وطلب تثبيت المقاعد، وعرض حجوزاته وعمولته' },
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
      { key: 'hr.all_branches', label: 'التعامل مع موظفي كل الفروع (بدونها موظفو فرعه فقط)' },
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

/** The program each permission group is used in, so the jobs screen can show them app by app. */
export const PERMISSION_APPS = {
  team: 'تطبيق الفريق (المشرفون والسائقون)',
  counter: 'الكاونتر: اللوحة وبرنامج الكاشير',
  panel: 'لوحة التحكم',
} as const;
export type PermissionApp = keyof typeof PERMISSION_APPS;

const GROUP_APPS: Record<string, PermissionApp> = {
  'طاقم الرحلة (التطبيق)': 'team',
  'اللاسلكي': 'team',
  'الحجوزات': 'counter',
  'الصندوق والعهد': 'counter',
  'المسوّقون': 'counter',
};

/** PERMISSION_GROUPS with the app each belongs to, as the panel draws them. */
export const PERMISSION_GROUPS_BY_APP = PERMISSION_GROUPS.map((group) => ({ ...group, app: GROUP_APPS[group.title] ?? ('panel' as PermissionApp) }));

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
const crewJobPermissions = { supervisor: [...SUPERVISOR_CREW_PERMISSIONS] as string[], driver: [...DRIVER_CREW_PERMISSIONS] as string[] };
export function setCrewJobPermissions(next: { supervisor?: string[] | null; driver?: string[] | null }) {
  if (next.supervisor) crewJobPermissions.supervisor = next.supervisor;
  if (next.driver) crewJobPermissions.driver = next.driver;
}

/** What to select on a user's rank for permissionsOf: the rank's own permissions and its job's. */
export const RANK_PERMISSIONS_SELECT = { permissions: true, job: { select: { permissions: true } } } as const;

export const ALL_PERMISSIONS =PERMISSION_GROUPS.flatMap((group) => group.items.map((item) => item.key)) as Permission[];

/** Holding the right to send must not itself make someone a member of a section, so the notifications group is not one. */
export const NOTIFICATION_SECTIONS = PERMISSION_GROUPS.filter((group) => group.title !== NOTIFICATIONS_GROUP_TITLE).map((group) => ({
  title: group.title as string,
  permissions: group.items.map((item) => item.key as string),
}));

/**
 * Admins hold everything, so a new permission can never lock the owner out. Anyone else holds their job's and their rank's
 * permissions, adjusted by what was added or removed for them personally; a staff account without a rank holds only what was added.
 */
export function permissionsOf(user: {
  role: Role | string;
  rank?: { permissions: string[]; canSupervise?: boolean; canDrive?: boolean; job?: { permissions: string[] } | null } | null;
  extraPermissions?: string[];
  revokedPermissions?: string[];
  canSupervise?: boolean;
  canDrive?: boolean;
}): string[] {
  if (user.role === 'ADMIN') return ALL_PERMISSIONS;
  if (user.role === 'PASSENGER') return [];
  const revoked = new Set(user.revokedPermissions ?? []);
  // An employee marked as a supervisor or a driver works their trips from the crew app, whatever their rank.
  // Marked on the account, or by a rank set to be put on trips.
  const supervises = user.canSupervise || !!user.rank?.canSupervise;
  const drives = user.canDrive || !!user.rank?.canDrive;
  const crew = [...(supervises ? crewJobPermissions.supervisor : []), ...(drives ? crewJobPermissions.driver : [])];
  const job = user.rank?.job?.permissions ?? [];
  return [...new Set([...job, ...(user.rank?.permissions ?? []), ...crew, ...(user.extraPermissions ?? [])])].filter((permission) => !revoked.has(permission));
}
