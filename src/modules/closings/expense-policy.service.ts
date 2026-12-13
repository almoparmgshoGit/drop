import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ExpenseApprover, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { assertCity } from '../../common/utils/city-scope.util';
import { actorCityAccess } from '../cash/cash-box.util';
import { CashActor } from '../cash/cash.service';

type Db = Prisma.TransactionClient;

/** The global layer of the policy, in the Setting table. */
export const CASH_BOX_POLICY_KEY = 'cashBoxPolicy';

/**
 * «إعدادات المصاريف والصناديق»: the rules of paying expenses from the cashier, branch and city boxes. Limits and
 * thresholds are in riyals; null means no limit (nothing waits for approval, no invoice is required).
 */
export interface CashBoxPolicy {
  /** السماح بصرف مصاريف الرحلات من نقد الكاشير مباشرة. */
  cashierTripExpensesAllowed: boolean;
  /** ربط كل مصروف من صندوق الكاشير برحلة إلزاميًا. */
  cashierTripRequired: boolean;
  /** رحلات اليوم والقادمة فقط (لا صرف على رحلة مقفلة). */
  cashierOpenTripsOnly: boolean;
  /** منع المصاريف العامة من الكاشير: بنود «رحلة» فقط. */
  cashierNoGeneral: boolean;
  /** حد المصروف الواحد من صندوق الكاشير: فوقه ينتظر الاعتماد. */
  cashierSingleLimit: number | null;
  /** الحد اليومي لمصاريف الكاشير. */
  cashierDailyLimit: number | null;
  /** فاتورة إلزامية من هذا المبلغ فأكثر. */
  cashierInvoiceAbove: number | null;
  /** فوق الحد يعتمده. */
  cashierAboveApprover: ExpenseApprover;
  /** صندوق الفرع: الصرف بدون موافقة حتى (فوقه ينتظر اعتماد مدير المدينة). */
  branchSpendLimit: number | null;
  branchInvoiceAbove: number | null;
  /** صندوق المدينة: الصرف بدون موافقة حتى (فوقه ينتظر اعتماد المالك). */
  citySpendLimit: number | null;
  cityInvoiceAbove: number | null;
}

export type PolicyKey = keyof CashBoxPolicy;
export type PolicySource = 'DEFAULT' | 'GLOBAL' | 'CITY' | 'BRANCH';

/** Nothing limited and nothing required: every expense goes through as before the city boxes. */
export const DEFAULT_CASH_BOX_POLICY: CashBoxPolicy = {
  cashierTripExpensesAllowed: true,
  cashierTripRequired: false,
  cashierOpenTripsOnly: false,
  cashierNoGeneral: false,
  cashierSingleLimit: null,
  cashierDailyLimit: null,
  cashierInvoiceAbove: null,
  cashierAboveApprover: 'BRANCH_TREASURER',
  branchSpendLimit: null,
  branchInvoiceAbove: null,
  citySpendLimit: null,
  cityInvoiceAbove: null,
};

const BOOLEAN_KEYS: PolicyKey[] = ['cashierTripExpensesAllowed', 'cashierTripRequired', 'cashierOpenTripsOnly', 'cashierNoGeneral'];
const AMOUNT_KEYS: PolicyKey[] = ['cashierSingleLimit', 'cashierDailyLimit', 'cashierInvoiceAbove', 'branchSpendLimit', 'branchInvoiceAbove', 'citySpendLimit', 'cityInvoiceAbove'];
export const POLICY_KEYS = Object.keys(DEFAULT_CASH_BOX_POLICY) as PolicyKey[];

export const APPROVER_LABELS: Record<ExpenseApprover, string> = {
  BRANCH_TREASURER: 'أمين صندوق الفرع',
  CITY_MANAGER: 'مدير المدينة',
  OWNER: 'المالك',
};

/**
 * Checks a stored or sent layer and keeps only the known keys it sets. strict: a wrong value is refused (a request);
 * otherwise it is dropped (a stored layer written by hand), so a bad value never stops the boxes.
 */
export function cleanPolicyLayer(raw: unknown, strict = false): Partial<CashBoxPolicy> {
  if (raw === null || raw === undefined) return {};
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      if (strict) throw new BadRequestException('إعدادات الصناديق غير صحيحة');
      return {};
    }
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    if (strict) throw new BadRequestException('إعدادات الصناديق غير صحيحة');
    return {};
  }
  const source = value as Record<string, unknown>;
  const out: Partial<CashBoxPolicy> = {};
  const bad = (key: string) => {
    if (strict) throw new BadRequestException(`قيمة «${key}» غير صحيحة`);
  };
  for (const key of BOOLEAN_KEYS) {
    if (!(key in source) || source[key] === undefined) continue;
    if (typeof source[key] === 'boolean') (out as Record<string, unknown>)[key] = source[key];
    else bad(key);
  }
  for (const key of AMOUNT_KEYS) {
    if (!(key in source) || source[key] === undefined) continue;
    const item = source[key];
    if (item === null || item === '') (out as Record<string, unknown>)[key] = null;
    else {
      const amount = typeof item === 'string' ? Number(item) : item;
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= 9_999_999) (out as Record<string, unknown>)[key] = Math.round(amount * 100) / 100;
      else bad(key);
    }
  }
  if ('cashierAboveApprover' in source && source.cashierAboveApprover !== undefined) {
    const approver = source.cashierAboveApprover;
    if (typeof approver === 'string' && approver in APPROVER_LABELS) out.cashierAboveApprover = approver as ExpenseApprover;
    else bad('cashierAboveApprover');
  }
  if (strict) {
    const unknown = Object.keys(source).filter((key) => !(POLICY_KEYS as string[]).includes(key));
    if (unknown.length) throw new BadRequestException(`إعداد غير معروف: ${unknown.join('، ')}`);
  }
  return out;
}

/** The three layers of a branch or a city. */
async function layersOf(db: Db, target: { branchId?: string | null; cityId?: string | null }) {
  let cityId = target.cityId ?? null;
  let branchLayer: Partial<CashBoxPolicy> = {};
  if (target.branchId) {
    const branch = await db.branch.findUnique({ where: { id: target.branchId }, select: { cityId: true, boxPolicy: true } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    cityId = branch.cityId;
    branchLayer = cleanPolicyLayer(branch.boxPolicy);
  }
  const [setting, city] = await Promise.all([
    db.setting.findUnique({ where: { key: CASH_BOX_POLICY_KEY } }),
    cityId ? db.city.findUnique({ where: { id: cityId }, select: { boxPolicy: true } }) : Promise.resolve(null),
  ]);
  return { cityId, global: cleanPolicyLayer(setting?.value), city: cleanPolicyLayer(city?.boxPolicy), branch: branchLayer };
}

/**
 * The rules that apply to a branch (its city's rules with its own overrides) or to a city box: the global setting, then the
 * city's boxPolicy, then the branch's. A key a layer does not set is inherited. With neither, the global rules.
 */
export async function effectivePolicy(db: Db, target: { branchId?: string | null; cityId?: string | null }): Promise<CashBoxPolicy> {
  return (await resolvePolicy(db, target)).effective;
}

async function resolvePolicy(db: Db, target: { branchId?: string | null; cityId?: string | null }) {
  const layers = await layersOf(db, target);
  const effective = { ...DEFAULT_CASH_BOX_POLICY } as Record<PolicyKey, unknown>;
  const sources = {} as Record<PolicyKey, PolicySource>;
  for (const key of POLICY_KEYS) {
    sources[key] = 'DEFAULT';
    for (const [source, layer] of [['GLOBAL', layers.global], ['CITY', layers.city], ['BRANCH', layers.branch]] as const) {
      if (key in layer) {
        effective[key] = layer[key];
        sources[key] = source;
      }
    }
  }
  return { layers, effective: effective as unknown as CashBoxPolicy, sources };
}

/** «إعدادات المصاريف والصناديق»: the cashBoxPolicy setting with each city's and branch's overrides. */
@Injectable()
export class ExpensePolicyService {
  constructor(private prisma: PrismaService) {}

  effective(target: { branchId?: string | null; cityId?: string | null }, db: Db = this.prisma) {
    return effectivePolicy(db, target);
  }

  /** The rules that apply to a city or one of its branches, where each value comes from, and every layer as stored. */
  async get(actor: CashActor, query: { cityId?: string; branchId?: string }) {
    const access = await actorCityAccess(this.prisma, actor);
    let cityId = query.cityId || null;
    let branch: { id: string; name: string; cityId: string } | null = null;
    if (query.branchId) {
      branch = await this.prisma.branch.findUnique({ where: { id: query.branchId }, select: { id: true, name: true, cityId: true } });
      if (!branch) throw new NotFoundException('الفرع غير موجود');
      if (cityId && cityId !== branch.cityId) throw new BadRequestException('هذا الفرع ليس من المدينة المختارة');
      cityId = branch.cityId;
    }
    // Held to some cities, the page opens on their (first) city.
    if (!cityId && !access.all) cityId = access.cityIds[0] ?? null;
    if (cityId) assertCity(access, cityId);
    const city = cityId ? await this.prisma.city.findUnique({ where: { id: cityId }, select: { id: true, name: true, code: true } }) : null;
    if (cityId && !city) throw new NotFoundException('المدينة غير موجودة');
    const resolved = await resolvePolicy(this.prisma, { branchId: branch?.id, cityId });
    const [cities, branches] = await Promise.all([
      this.prisma.city.findMany({ where: access.all ? {} : { id: { in: access.cityIds } }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
      cityId ? this.prisma.branch.findMany({ where: { cityId }, select: { id: true, name: true, isActive: true, boxPolicy: true }, orderBy: [{ isActive: 'desc' }, { name: 'asc' }] }) : Promise.resolve([]),
    ]);
    return {
      scope: branch ? 'BRANCH' : city ? 'CITY' : 'GLOBAL',
      city,
      branch: branch && { id: branch.id, name: branch.name },
      canEditGlobal: access.all,
      effective: resolved.effective,
      sources: resolved.sources,
      layers: resolved.layers,
      defaults: DEFAULT_CASH_BOX_POLICY,
      approvers: Object.entries(APPROVER_LABELS).map(([key, label]) => ({ key, label })),
      cities,
      branches: branches.map((row) => ({ id: row.id, name: row.name, isActive: row.isActive, hasOverride: Object.keys(cleanPolicyLayer(row.boxPolicy)).length > 0 })),
    };
  }

  /**
   * Saves one layer. GLOBAL (every city in reach only): the keys sent replace the stored ones, the rest keep their value.
   * CITY / BRANCH: the layer becomes exactly what is sent (a key left out is inherited again); policy null clears it.
   */
  async save(actor: CashActor, dto: { scope: 'GLOBAL' | 'CITY' | 'BRANCH'; cityId?: string; branchId?: string; policy: Record<string, unknown> | null }) {
    const access = await actorCityAccess(this.prisma, actor);
    const layer = cleanPolicyLayer(dto.policy, true);
    if (dto.scope === 'GLOBAL') {
      if (!access.all) throw new ForbiddenException('الإعدادات العامة لكل المدن لمن يصل إلى كل المدن');
      const stored = await this.prisma.setting.findUnique({ where: { key: CASH_BOX_POLICY_KEY } });
      const value = JSON.stringify({ ...DEFAULT_CASH_BOX_POLICY, ...cleanPolicyLayer(stored?.value), ...layer });
      await this.prisma.setting.upsert({ where: { key: CASH_BOX_POLICY_KEY }, create: { key: CASH_BOX_POLICY_KEY, value }, update: { value } });
      return this.get(actor, {});
    }
    const json = dto.policy === null || !Object.keys(layer).length ? Prisma.DbNull : (layer as Prisma.InputJsonValue);
    if (dto.scope === 'CITY') {
      if (!dto.cityId) throw new BadRequestException('اختر المدينة');
      assertCity(access, dto.cityId);
      const city = await this.prisma.city.count({ where: { id: dto.cityId } });
      if (!city) throw new NotFoundException('المدينة غير موجودة');
      await this.prisma.city.update({ where: { id: dto.cityId }, data: { boxPolicy: json } });
      return this.get(actor, { cityId: dto.cityId });
    }
    if (!dto.branchId) throw new BadRequestException('اختر الفرع');
    const branch = await this.prisma.branch.findUnique({ where: { id: dto.branchId }, select: { cityId: true } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    assertCity(access, branch.cityId);
    await this.prisma.branch.update({ where: { id: dto.branchId }, data: { boxPolicy: json } });
    return this.get(actor, { branchId: dto.branchId });
  }
}
