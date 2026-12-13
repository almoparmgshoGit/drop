import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, mergeMap } from 'rxjs';
import { PrismaService } from '../../common/services/prisma.service';
import { PERMISSION_USER_SELECT, cityPermissionsOf, permissionsOf, programOfRequest } from '../../common/permissions';

type Signed = { id?: string; permissions?: unknown };

/**
 * Each program (panel, cashier, team app) has its own permissions. The sign-in, refresh and profile answers carry the
 * employee's permissions; this puts in those of the program that asked (and, for the editors' screens, what the employee
 * holds in any program as allPermissions). A client that does not say which program it is keeps every program's, as before.
 */
@Injectable()
export class ProgramPermissionsInterceptor implements NestInterceptor {
  constructor(private prisma: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const program = programOfRequest(context.switchToHttp().getRequest());
    return next.handle().pipe(
      mergeMap(async (body: any) => {
        const user: Signed | undefined = body && typeof body === 'object' ? (Array.isArray(body.permissions) ? body : body.user) : undefined;
        if (!user?.id || !Array.isArray(user.permissions)) return body;
        const holder = await this.prisma.user.findUnique({ where: { id: user.id }, select: PERMISSION_USER_SELECT });
        if (!holder) return body;
        const scoped = { ...user, permissions: permissionsOf(holder, program), allPermissions: permissionsOf(holder),
          // «مدينته»: held at city level, in this program and in any program (for the permission editors).
          cityPermissions: cityPermissionsOf(holder, program),
          allCityPermissions: cityPermissionsOf(holder),
          program: program ?? null,
        };
        return user === body ? scoped : { ...body, user: scoped };
      }),
    );
  }
}
