import { controlsLockOf, hiddenJourneyIds, hiddenTripIds, lockAuthorityOf, lockOpenFor } from './trip-account-lock.util';

const user = (over: Partial<Parameters<typeof lockAuthorityOf>[0]> = {}) => ({ role: 'STAFF', allPermissions: [], allCityPermissions: [], cityIds: ['jeddah'], ...over });
const LOCK = 'trip_accounts.lock';

describe('lockAuthorityOf', () => {
  it('opens everything to the admin, the owner and a general manager over every city', () => {
    expect(lockAuthorityOf(user({ role: 'ADMIN' }))).toEqual({ kind: 'ALL' });
    expect(lockAuthorityOf(user({ allPermissions: [LOCK], cityIds: null }))).toEqual({ kind: 'ALL' });
    expect(lockAuthorityOf(user({ allPermissions: ['owner.confirm', 'cities.all'] }))).toEqual({ kind: 'ALL' });
  });

  it('keeps a general manager at city level to their cities', () => {
    const authority = lockAuthorityOf(user({ allPermissions: [LOCK], allCityPermissions: [LOCK] }));
    expect(controlsLockOf(authority, { ownerCityId: 'jeddah' })).toBe(true);
    expect(controlsLockOf(authority, { ownerCityId: 'riyadh' })).toBe(false);
  });

  it('gives nothing to a manager of one branch, or to a city manager without the key', () => {
    expect(lockAuthorityOf(user({ allPermissions: [LOCK] }))).toEqual({ kind: 'NONE' });
    expect(lockAuthorityOf(user({ allPermissions: ['trip_accounts.manage'], allCityPermissions: ['trip_accounts.manage'] }))).toEqual({ kind: 'NONE' });
  });
});

describe('lockOpenFor', () => {
  const now = new Date('2027-01-01T10:00:00Z');
  const lock = (until: string | null) => ({ trip: { ownerCityId: 'jeddah' }, members: [{ userId: 'u1', grantedUntil: until ? new Date(until) : null }] });
  it('needs a pass that has not run out, and the pass is its holder\'s alone', () => {
    expect(lockOpenFor({ kind: 'NONE' }, lock(null), 'u1', now)).toBe(false);
    expect(lockOpenFor({ kind: 'NONE' }, lock('2027-01-01T10:20:00Z'), 'u1', now)).toBe(true);
    expect(lockOpenFor({ kind: 'NONE' }, lock('2027-01-01T10:00:00Z'), 'u1', now)).toBe(false);
    expect(lockOpenFor({ kind: 'NONE' }, lock('2027-01-01T10:20:00Z'), 'u2', now)).toBe(false);
  });
});

describe('hiddenJourneyIds', () => {
  const rows = [
    { tripId: 'd1', trip: { ownerCityId: 'jeddah' }, members: [] },
    { tripId: 'd2', trip: { ownerCityId: 'riyadh' }, members: [] },
  ];
  const prisma = (locks: unknown[]) =>
    ({ tripAccountLock: { findMany: jest.fn().mockResolvedValue(locks) }, trip: { findMany: jest.fn().mockResolvedValue([{ id: 'r2' }]) } }) as never;
  const actor = (over = {}) => ({ userId: 'u1', ...user(over) });

  it('hides nothing from a system job or when nothing is locked', async () => {
    expect((await hiddenJourneyIds(prisma(rows), undefined)).size).toBe(0);
    expect((await hiddenJourneyIds(prisma([]), actor())).size).toBe(0);
  });

  it('hides what the reader does not control, and both legs of it', async () => {
    expect([...(await hiddenJourneyIds(prisma(rows), actor()))]).toEqual(['d1', 'd2']);
    expect([...(await hiddenTripIds(prisma(rows), actor({ allCityPermissions: [LOCK] })))]).toEqual(['d2', 'r2']);
    expect((await hiddenJourneyIds(prisma(rows), actor({ role: 'ADMIN' }))).size).toBe(0);
  });
});
