import { awaitsDecision, countJourneys, decisionCode, suggestedEmployeeOf } from './uncollected.util';

const leg = (tripStatus: 'PUBLISHED' | 'COMPLETED' | 'CANCELLED', status: 'PENDING' | 'CONFIRMED' | 'BOARDED' | 'PENDING_CANCELLATION_REVIEW' = 'CONFIRMED') => ({ status, marketerApproval: null, trip: { tripStatus } });

describe('decisions on what a finished trip left unpaid', () => {
  it('waits for every trip of the booking to be executed', () => {
    expect(awaitsDecision([leg('COMPLETED')])).toBe(true);
    expect(awaitsDecision([leg('COMPLETED'), leg('PUBLISHED')])).toBe(false);
    expect(awaitsDecision([leg('COMPLETED'), leg('COMPLETED', 'BOARDED')])).toBe(true);
  });

  it('leaves out what is under review, awaiting approval or never confirmed', () => {
    expect(awaitsDecision([leg('COMPLETED', 'PENDING_CANCELLATION_REVIEW')])).toBe(false);
    expect(awaitsDecision([leg('COMPLETED', 'PENDING')])).toBe(false);
    expect(awaitsDecision([{ ...leg('COMPLETED'), marketerApproval: 'PENDING' }])).toBe(false);
    expect(awaitsDecision([])).toBe(false);
  });

  it('counts an outbound and its return as one booking', () => {
    expect(countJourneys([{ id: 'a', groupReference: 'G1' }, { id: 'b', groupReference: 'G1' }, { id: 'c', groupReference: null }])).toBe(2);
  });

  it('suggests the assigned employee, else whoever made the booking', () => {
    const head = { collectionAssigneeId: null, collectionAssigneeName: null, collectionAssignee: null, createdById: 'u1', createdByName: 'أ' };
    expect(suggestedEmployeeOf(head)).toEqual({ id: 'u1', name: 'أ', why: 'creator' });
    expect(suggestedEmployeeOf({ ...head, collectionAssigneeId: 'u2', collectionAssigneeName: 'ب' })).toEqual({ id: 'u2', name: 'ب', why: 'assignee' });
    expect(suggestedEmployeeOf({ ...head, createdById: null })).toBeNull();
    expect(decisionCode(7)).toBe('UD-0007');
  });
});
