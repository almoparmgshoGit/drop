import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { reportError } from '../monitoring/error-reporter';

const KNOWN_ERRORS: Record<string, { status: number; message: string }> = {
  P2002: { status: HttpStatus.CONFLICT, message: 'هذه القيمة مستخدمة مسبقًا' },
  P2003: { status: HttpStatus.CONFLICT, message: 'لا يمكن تنفيذ العملية لوجود بيانات مرتبطة' },
  P2014: { status: HttpStatus.CONFLICT, message: 'لا يمكن تنفيذ العملية لوجود بيانات مرتبطة' },
  P2025: { status: HttpStatus.NOT_FOUND, message: 'العنصر المطلوب غير موجود' },
};

/** PostgreSQL 18 reports a blocked delete as 23001 instead of 23503, and this Prisma version passes that code on unmapped. */
const isRestrictViolation = (exception: unknown) => exception instanceof Prisma.PrismaClientUnknownRequestError && exception.message.includes('code: "23001"');

@Catch(Prisma.PrismaClientKnownRequestError, Prisma.PrismaClientValidationError, Prisma.PrismaClientUnknownRequestError)
export class PrismaExceptionFilter implements ExceptionFilter {
  catch(exception: Prisma.PrismaClientKnownRequestError | Prisma.PrismaClientValidationError | Prisma.PrismaClientUnknownRequestError, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    const known = exception instanceof Prisma.PrismaClientKnownRequestError ? KNOWN_ERRORS[exception.code] : isRestrictViolation(exception) ? KNOWN_ERRORS.P2003 : undefined;
    const status = known?.status ?? (exception instanceof Prisma.PrismaClientValidationError ? HttpStatus.BAD_REQUEST : HttpStatus.INTERNAL_SERVER_ERROR);
    // A malformed query is a bug in the code, not the user's input: keep its detail in the server log to find it.
    if (exception instanceof Prisma.PrismaClientValidationError) {
      const req = host.switchToHttp().getRequest?.();
      console.error(`Prisma validation error on ${req?.method ?? ''} ${req?.route?.path ?? req?.url ?? ''}:`, exception.message);
    }
    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      console.error(exception);
      // The request is read only for its route and account id; the reporter strips everything personal.
      reportError(exception, host.switchToHttp().getRequest?.());
    }
    response.status(status).json({
      statusCode: status,
      message: known?.message ?? (status === HttpStatus.BAD_REQUEST ? 'البيانات المرسلة غير صحيحة' : 'حدث خطأ في الخادم'),
    });
  }
}
