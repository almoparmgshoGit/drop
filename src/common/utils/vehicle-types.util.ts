import { VehicleKind } from '@prisma/client';
import { SinglesRange, singlesRangeFor } from './singles-seats.util';

/**
 * The vehicle types the fleet is made of, e.g. "حافلة 49 راكب" or "فان 13 راكب", kept as one JSON setting. A vehicle
 * linked to a type takes its kind and seat count, and by default its seat rules: where singles sit (every other seat is
 * the families') and how full the bus must be before singles may take family seats. A vehicle may keep a range of its
 * own and a trip a percent of its own; whatever they leave empty follows the type, and the type the general settings.
 */
export const VEHICLE_TYPES_KEY = 'vehicleTypes';

export type VehicleType = {
  id: string;
  name: string;
  kind: VehicleKind;
  seatCount: number;
  /** Lists saved before types had seat rules lack these; such a type follows the general settings for its size. */
  singlesFromSeat?: number;
  singlesToSeat?: number;
  /** Empty follows the general settings' singlesOverflowPercent. */
  singlesOverflowPercent?: number | null;
};

/** What the client listed, until the settings page saves its own list. */
export const DEFAULT_VEHICLE_TYPES: VehicleType[] = [
  { id: 'bus-49', name: 'حافلة 49 راكب', kind: 'BUS', seatCount: 49 },
  { id: 'bus-50', name: 'حافلة 50 راكب', kind: 'BUS', seatCount: 50 },
  { id: 'coaster-28', name: 'كوستر 28 راكب', kind: 'MINIBUS', seatCount: 28 },
  { id: 'van-13', name: 'فان 13 راكب', kind: 'VAN', seatCount: 13 },
];

export const isVehicleType = (row: any): row is VehicleType =>
  !!row && typeof row.id === 'string' && typeof row.name === 'string' && Object.values(VehicleKind).includes(row.kind) && Number.isInteger(row.seatCount);

/** The saved list, or the defaults until one is saved. A row damaged by hand is skipped rather than breaking the forms. */
export function parseVehicleTypes(value: string | null | undefined): VehicleType[] {
  if (value == null) return DEFAULT_VEHICLE_TYPES;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(isVehicleType) : DEFAULT_VEHICLE_TYPES;
  } catch {
    return DEFAULT_VEHICLE_TYPES;
  }
}

/** The type's own range when it has one that fits it, otherwise the general settings drawn to its size. */
export function typeSinglesRange(type: VehicleType, settings: SinglesRange): SinglesRange {
  const own = type.singlesFromSeat && type.singlesToSeat ? { from: type.singlesFromSeat, to: type.singlesToSeat } : null;
  return own && own.from >= 1 && own.from <= own.to && own.to <= type.seatCount ? own : singlesRangeFor(settings, type.seatCount);
}

export type SinglesSource = 'BUS' | 'TYPE' | 'SETTINGS';

export type BusSeatsRow = { seatCount: number; vehicleTypeId: string | null; singlesFromSeat: number | null; singlesToSeat: number | null };

/**
 * Where singles sit on a vehicle: its own range when it keeps one, else its type's, else the general settings drawn to its
 * size. A type only counts while its seats are the vehicle's, so a type edited out from under a vehicle cannot misplace it.
 */
export function resolveBusSingles(bus: BusSeatsRow, types: VehicleType[], settings: SinglesRange): { range: SinglesRange; source: SinglesSource } {
  if (bus.singlesFromSeat != null && bus.singlesToSeat != null) return { range: { from: bus.singlesFromSeat, to: bus.singlesToSeat }, source: 'BUS' };
  const type = typeOfBus(bus, types);
  if (type) return { range: typeSinglesRange(type, settings), source: 'TYPE' };
  return { range: singlesRangeFor(settings, bus.seatCount), source: 'SETTINGS' };
}

export const typeOfBus = (bus: { seatCount: number; vehicleTypeId: string | null }, types: VehicleType[]) => {
  const type = bus.vehicleTypeId ? types.find((row) => row.id === bus.vehicleTypeId) : undefined;
  return type && type.seatCount === bus.seatCount ? type : undefined;
};
