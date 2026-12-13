import { SetMetadata } from '@nestjs/common';
import { Permission } from '../permissions';

export const IS_PUBLIC_KEY = 'isPublic';
export const PERMISSIONS_KEY = 'permissions';
export const SKIP_AUDIT_KEY = 'skipAudit';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
/** For writes that only affect the caller's own view, which would otherwise bury real operations in the audit log. */
export const SkipAudit = () => SetMetadata(SKIP_AUDIT_KEY, true);
/** Holding any one of the listed permissions opens the route. */
export const RequirePermission = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);
export const SELLS_FOREIGN_TRIPS_KEY = 'sellsForeignTrips';
/**
 * A sale route (seat map, booking a seat, adding to a booking): a branch may sell another city's trip, so the trip's
 * owning city is not checked here. Management, finance, manifests and reports stay held to the employee's cities.
 */
export const SellsForeignTrips = () => SetMetadata(SELLS_FOREIGN_TRIPS_KEY, true);
export const EXPORT_PERMISSION_KEY = 'requiresExport';
/** On top of the route's own permission: files of reports and statements leave the system only with the export permission. */
export const RequireExportPermission = () => SetMetadata(EXPORT_PERMISSION_KEY, true);
