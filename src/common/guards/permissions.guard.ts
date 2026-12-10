import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EXPORT_PERMISSION_KEY, PERMISSIONS_KEY } from '../decorators/auth.decorators';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const exportOnly = this.reflector.getAllAndOverride<boolean>(EXPORT_PERMISSION_KEY, [context.getHandler(), context.getClass()]);
    if (!required && !exportOnly) {
      return true;
    }
    const { user } = context.switchToHttp().getRequest();
    if (!user || (required && !required.some((permission) => user.permissions?.includes(permission)))) {
      throw new ForbiddenException('ليست لديك صلاحية لتنفيذ هذا الإجراء');
    }
    // Report files leave the system only with the export permission, whatever else the route asks for.
    if (exportOnly && !user.permissions?.includes('analytics.export')) {
      throw new ForbiddenException('تصدير التقارير وتنزيلها لمن يملك صلاحية تصدير التقارير فقط');
    }
    return true;
  }
}
