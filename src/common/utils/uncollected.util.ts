import { BookingStatus, MarketerApproval, TripStatus } from '@prisma/client';

/** What «غير محصّل بعد الرحلة» and the collection list both say of a booking still owing after its trips ended. */
export const DECISION_MODE_LABELS: Record<string, string> = { DEDUCT: 'خصم كامل من راتب الموظف', PARTIAL: 'خصم جزئي من الراتب وإعفاء الباقي', WAIVE: 'إعفاء كامل (خسارة على الشركة)' };
/** The same in the few words a table cell holds. */
export const DECISION_MODE_SHORT: Record<string, string> = { DEDUCT: 'خصم من الراتب', PARTIAL: 'خصم جزئي وإعفاء الباقي', WAIVE: 'إعفاء كامل' };

export const decisionCode = (number: number) => `UD-${String(number).padStart(4, '0')}`;

/** A booking that was confirmed (or boarded) and never paid in full; an unconfirmed app booking (PENDING) is not chased. */
export const OWING_STATUSES: BookingStatus[] = ['CONFIRMED', 'BOARDED'];

type DecisionLeg = { status: BookingStatus; marketerApproval: MarketerApproval | null; trip: { tripStatus: TripStatus } };

/** Whether a whole booking (its live records, outbound and return) may be decided on: every trip of it is over. */
export const awaitsDecision = (legs: DecisionLeg[]) =>
  legs.length > 0 &&
  legs.every((leg) => leg.trip.tripStatus === 'COMPLETED' && leg.status !== 'PENDING_CANCELLATION_REVIEW' && leg.marketerApproval !== 'PENDING') &&
  legs.some((leg) => OWING_STATUSES.includes(leg.status));

/** When a trip is over: its expected arrival, else its scheduled one. */
export const tripEndedAt = (trip: { arrivalTime: Date; estimatedArrivalAt: Date | null }) => trip.estimatedArrivalAt ?? trip.arrivalTime;

type Responsible = { collectionAssigneeId: string | null; collectionAssigneeName: string | null; collectionAssignee: { name: string | null } | null; createdById: string | null; createdByName: string | null };

/** Who answers for a journey's unpaid balance: whoever its collection was assigned to, else whoever made it. */
export function suggestedEmployeeOf(head: Responsible): { id: string; name: string | null; why: 'assignee' | 'creator' } | null {
  if (head.collectionAssigneeId) return { id: head.collectionAssigneeId, name: head.collectionAssignee?.name ?? head.collectionAssigneeName, why: 'assignee' };
  if (head.createdById) return { id: head.createdById, name: head.createdByName, why: 'creator' };
  return null;
}

/** Bookings, not records: an outbound and its return are one booking whatever each of them still owes. */
export const countJourneys = (rows: { id: string; groupReference: string | null }[]) => new Set(rows.map((row) => row.groupReference ?? row.id)).size;
