import { readFileSync } from 'fs';
import { join } from 'path';
import { TripLiveStatus, TripStatus } from '@prisma/client';
import { screenLabel } from '../request-context';
import { journeyStage, startDueAlert, stageLogView, tripStageOf } from './trip-stage.util';

const past = new Date('2026-12-01T10:00:00Z');
const now = new Date('2026-12-01T12:00:00Z');

describe('the one status of a trip', () => {
  const table: Array<[TripStatus, TripLiveStatus, string]> = [
    ['DRAFT', 'NOT_STARTED', 'DRAFT'],
    ['PUBLISHED', 'NOT_STARTED', 'OPEN'],
    ['PUBLISHED', 'AT_POINT', 'ON_ROAD'],
    ['PUBLISHED', 'ON_ROAD', 'ON_ROAD'],
    ['PUBLISHED', 'STOPPED', 'ON_ROAD'],
    ['PUBLISHED', 'ARRIVED', 'EXECUTED'],
    // An employee marks it executed: executed everywhere, whatever the crew last reported.
    ['COMPLETED', 'NOT_STARTED', 'EXECUTED'],
    ['COMPLETED', 'ON_ROAD', 'EXECUTED'],
    ['CANCELLED', 'ON_ROAD', 'CANCELLED'],
    ['CANCELLED', 'ARRIVED', 'CANCELLED'],
  ];
  it.each(table)('%s + %s is %s', (tripStatus, liveStatus, stage) => {
    expect(tripStageOf({ tripStatus, liveStatus })).toBe(stage);
  });

  it('warns that its time has come only while it is open', () => {
    expect(startDueAlert({ stage: 'OPEN', departureTime: past }, now)).toBe('تنبيه: حان موعدها');
    expect(startDueAlert({ stage: 'OPEN', departureTime: now }, past)).toBeNull();
    for (const stage of ['DRAFT', 'ON_ROAD', 'EXECUTED', 'CANCELLED'] as const) expect(startDueAlert({ stage, departureTime: past }, now)).toBeNull();
  });

  it('executes the journey only once both ways are', () => {
    expect(journeyStage(['EXECUTED', 'OPEN'])).toBe('ON_ROAD');
    expect(journeyStage(['EXECUTED', 'ON_ROAD'])).toBe('ON_ROAD');
    expect(journeyStage(['EXECUTED', 'EXECUTED'])).toBe('EXECUTED');
    expect(journeyStage(['EXECUTED', 'CANCELLED'])).toBe('EXECUTED');
    expect(journeyStage(['OPEN', 'DRAFT'])).toBe('OPEN');
    expect(journeyStage(['CANCELLED', 'CANCELLED'])).toBe('CANCELLED');
  });

  it('is written the same way in the database trigger', () => {
    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20270223090000_trip_stage/migration.sql'), 'utf8');
    expect(sql).toContain(`WHEN status = 'CANCELLED' THEN 'CANCELLED'
    WHEN status = 'DRAFT' THEN 'DRAFT'
    WHEN status = 'COMPLETED' OR live = 'ARRIVED' THEN 'EXECUTED'
    WHEN live IN ('AT_POINT', 'ON_ROAD', 'STOPPED') THEN 'ON_ROAD'
    ELSE 'OPEN'`);
  });
});

describe('the status log', () => {
  const log = { id: '1', fromStage: 'OPEN' as const, toStage: 'EXECUTED' as const, actorId: null, actorName: 'النظام', program: null, screen: null, note: null, createdAt: now };
  it('names the system, or the program and screen', () => {
    expect(stageLogView(log)).toMatchObject({ isSystem: true, place: null, fromLabel: 'مفتوحة', toLabel: 'منفذة' });
    expect(stageLogView({ ...log, actorId: 'u', actorName: 'موظف', program: 'panel', screen: 'الرحلات' })).toMatchObject({ isSystem: false, place: 'لوحة التحكم · الرحلات' });
  });
  it('reads a screen from its address', () => {
    expect(screenLabel('/trips/abc?tab=1')).toBe('الرحلات');
    expect(screenLabel('/trips/board')).toBe('لوحة التشغيل');
    expect(screenLabel('/constructor')).toBeNull();
    expect(screenLabel(undefined)).toBeNull();
  });
});
