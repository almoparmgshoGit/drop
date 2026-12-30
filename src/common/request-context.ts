import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { Program, programOfRequest } from './permissions';

/**
 * The request being answered, for code deep below the controllers that must say who did something and from which screen
 * («سجل الحالة»). Empty outside a request: a sweep or a script is the system.
 */
const storage = new AsyncLocalStorage<{ req: Request; screenPath?: string }>();

export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  storage.run({ req }, () => next());
}

export interface RequestActor {
  userId: string;
  program: Program | null;
  screen: string | null;
}

/** Who is asking, once the auth guard has read their token; null for the system. */
export function requestActor(): RequestActor | null {
  const store = storage.getStore();
  const user = (store?.req as { user?: { userId?: string } } | undefined)?.user;
  if (!store || !user?.userId) return null;
  return { userId: user.userId, program: programOfRequest(store.req) ?? null, screen: screenLabel(store.screenPath ?? headerPath(store.req)) };
}

/**
 * The screen named in the request's body. The installed cashier program cannot send a new header (it answers the browser's
 * cross-origin check from a fixed list), so its status dialog says where it is in the body instead.
 */
export function setRequestScreen(path: string | undefined) {
  const store = storage.getStore();
  if (store && path) store.screenPath = path;
}

function headerPath(req: Request) {
  const raw = req.headers['x-durob-screen'];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** The first part of a panel or cashier address, and what its page is called. */
const SCREENS: Record<string, string> = {
  trips: 'الرحلات',
  'trips/board': 'لوحة التشغيل',
  schedule: 'جدول الرحلات',
  tracking: 'التتبع المباشر',
  dashboard: 'الرئيسية',
  manifests: 'الكشوفات',
  manifest: 'كشف الرحلة',
  'trip-accounts': 'حساب الرحلات',
  'trip-reports': 'تقارير الرحلات',
  reports: 'التقارير',
  bookings: 'الحجوزات',
  booking: 'الحجوزات',
  book: 'حجز جديد',
  supervisors: 'المشرفون',
  buses: 'الباصات',
  crews: 'الطواقم',
  packages: 'الباقات',
};

/** The Arabic name of the page an address opens; null when it is not one a status is changed from. */
export function screenLabel(path: string | undefined): string | null {
  if (!path) return null;
  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean);
  const key = [parts.slice(0, 2).join('/'), parts[0]].find((name) => name && Object.prototype.hasOwnProperty.call(SCREENS, name));
  return key ? SCREENS[key] : null;
}
