import { Prisma } from '@prisma/client';

/**
 * Who can be put on a trip as a supervisor or a driver: anyone whose rank's (or additional rank's) job is that role, anyone whose rank is set
 * for it by whoever made the rank, and any other employee marked for it on their account (a driver marked as a supervisor is both). Customers never are.
 */
export const SUPERVISOR_ELIGIBLE = {
  role: { not: 'PASSENGER' },
  OR: [
    { rank: { job: { tripRole: 'SUPERVISOR' } } },
    { rank: { canSupervise: true } },
    { extraRanks: { some: { rank: { job: { tripRole: 'SUPERVISOR' } } } } },
    { extraRanks: { some: { rank: { canSupervise: true } } } },
    { canSupervise: true },
  ],
} satisfies Prisma.UserWhereInput;

export const DRIVER_ELIGIBLE = {
  role: { not: 'PASSENGER' },
  OR: [
    { rank: { job: { tripRole: 'DRIVER' } } },
    { rank: { canDrive: true } },
    { extraRanks: { some: { rank: { job: { tripRole: 'DRIVER' } } } } },
    { extraRanks: { some: { rank: { canDrive: true } } } },
    { canDrive: true },
  ],
} satisfies Prisma.UserWhereInput;
