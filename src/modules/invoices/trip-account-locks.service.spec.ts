import * as argon2 from 'argon2';
import { PIN_ATTEMPTS, TripAccountLocksService } from './trip-account-locks.service';

type PinRow = { userId: string; pinHash: string; failedAttempts: number; blockedUntil: Date | null };

/** Just enough of the tables for opening a locked account: one trip, one lock, one allowed employee with a number. */
async function setup() {
  const pin: PinRow = { userId: 'u1', pinHash: await argon2.hash('4821'), failedAttempts: 0, blockedUntil: null };
  const member = { userId: 'u1', grantedUntil: null as Date | null };
  const log: string[] = [];
  const matches = (where: { blockedUntil?: null | { lte: Date }; failedAttempts?: { lt?: number; gte?: number } }) => {
    if (where.blockedUntil === null && pin.blockedUntil) return false;
    if (where.blockedUntil && !(pin.blockedUntil && pin.blockedUntil <= where.blockedUntil.lte)) return false;
    if (where.failedAttempts?.lt !== undefined && pin.failedAttempts >= where.failedAttempts.lt) return false;
    return where.failedAttempts?.gte === undefined || pin.failedAttempts >= where.failedAttempts.gte;
  };
  const write = (data: { failedAttempts?: number | { increment: number }; blockedUntil?: Date | null }) => {
    if (typeof data.failedAttempts === 'number') pin.failedAttempts = data.failedAttempts;
    else if (data.failedAttempts) pin.failedAttempts += data.failedAttempts.increment;
    if (data.blockedUntil !== undefined) pin.blockedUntil = data.blockedUntil;
  };
  const prisma = {
    trip: {
      findUnique: async ({ select }: { select: { reverseOf: { select: { accountLock: { select: { members: { where: { userId: string } } } } } } } }) => {
        const asking = select.reverseOf.select.accountLock.select.members.where.userId;
        return { id: 'd1', tripCode: 'D001', codeNumber: null, codePeriod: null, ownerCityId: 'jeddah', reverseTrip: null, reverseOf: null, accountLock: { lockedAt: new Date(), lockedByName: 'م', members: asking === 'u1' ? [{ ...member }] : [] } };
      },
    },
    tripAccountPin: {
      findUnique: async () => ({ ...pin }),
      update: async ({ data }: never) => write(data),
      updateMany: async ({ where, data }: never) => {
        if (!matches(where)) return { count: 0 };
        write(data);
        return { count: 1 };
      },
    },
    tripAccountLockMember: { updateMany: async ({ data }: { data: { grantedUntil: Date } }) => ((member.grantedUntil = data.grantedUntil), { count: 1 }) },
    tripAccountAccessLog: { count: async () => 0, create: async ({ data }: { data: { kind: string } }) => void log.push(data.kind) },
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  };
  const actor = { userId: 'u1', name: 'موظف', role: 'STAFF', allPermissions: ['trip_accounts.view'], allCityPermissions: [], cityIds: ['jeddah'] };
  return { service: new TripAccountLocksService(prisma as never), actor, pin, member, log };
}

describe('opening a locked trip account', () => {
  it('opens for a while with the right number and starts the count again', async () => {
    const { service, actor, pin, member, log } = await setup();
    await expect(service.open(actor, 'd1', '0000')).rejects.toThrow('المتبقي 4');
    const state = await service.open(actor, 'd1', '4821');
    expect(state.open).toBe(true);
    expect(member.grantedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(pin.failedAttempts).toBe(0);
    expect(log).toEqual(['FAILED', 'OPENED']);
  });

  it('stops entry after the last wrong try, even for the right number, until the stop runs out', async () => {
    const { service, actor, pin, log } = await setup();
    for (let i = 1; i < PIN_ATTEMPTS; i++) await expect(service.open(actor, 'd1', '0000')).rejects.toThrow('غير صحيح');
    await expect(service.open(actor, 'd1', '0000')).rejects.toThrow('توقف الدخول مؤقتًا');
    await expect(service.open(actor, 'd1', '4821')).rejects.toThrow('توقف الدخول مؤقتًا');
    expect(log).toEqual([...Array(PIN_ATTEMPTS).fill('FAILED'), 'BLOCKED']);
    pin.blockedUntil = new Date(Date.now() - 1000);
    expect((await service.open(actor, 'd1', '4821')).open).toBe(true);
  });

  it('does not let more tries through when they are sent together', async () => {
    const { service, actor, log } = await setup();
    await Promise.allSettled(Array.from({ length: 12 }, () => service.open(actor, 'd1', '0000')));
    expect(log.filter((kind) => kind === 'FAILED')).toHaveLength(PIN_ATTEMPTS);
  });

  it('turns away and writes down someone who is not on the list, and refuses them the lock itself', async () => {
    const { service, actor, log } = await setup();
    const other = { ...actor, userId: 'u2' };
    await expect(service.open(other, 'd1', '4821')).rejects.toThrow('لست من المسموح لهم');
    expect(log).toEqual(['DENIED']);
    await expect(service.unlock(actor, 'd1')).rejects.toThrow('للمدير العام');
  });
});
