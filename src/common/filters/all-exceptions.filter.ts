import { ArgumentsHost, BadRequestException, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { reportError } from '../monitoring/error-reporter';
import { PrismaExceptionFilter } from './prisma-exception.filter';

const isPrismaError = (exception: unknown) =>
  exception instanceof Prisma.PrismaClientKnownRequestError || exception instanceof Prisma.PrismaClientValidationError || exception instanceof Prisma.PrismaClientUnknownRequestError;

/**
 * Too many files, a file too large or an unexpected field: the sender's mistake, not a server error. Nest recognises these by
 * the wording of an older multer, so they are read here by code instead.
 */
const UPLOAD_ERRORS: Record<string, string> = {
  LIMIT_FILE_SIZE: 'حجم الملف أكبر من المسموح',
  LIMIT_FILE_COUNT: 'عدد الملفات أكبر من المسموح',
  LIMIT_UNEXPECTED_FILE: 'عدد الملفات أكبر من المسموح',
};
const isUploadError = (exception: unknown): exception is Error & { code?: string } => exception instanceof Error && exception.name === 'MulterError';

/**
 * Answers exactly as Nest always has, and reports every server error (5xx) to Sentry when it is configured.
 * Database errors go to PrismaExceptionFilter whichever filter Nest picks first, so its answers never change.
 */
@Catch()
export class AllExceptionsFilter extends BaseExceptionFilter {
  private readonly prismaFilter = new PrismaExceptionFilter();

  catch(exception: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') return super.catch(exception, host);
    if (isPrismaError(exception)) return this.prismaFilter.catch(exception as never, host);
    if (isUploadError(exception)) return super.catch(new BadRequestException(UPLOAD_ERRORS[exception.code ?? ''] ?? 'تعذر قراءة الملفات المرفوعة'), host);
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) reportError(exception, host.switchToHttp().getRequest());
    return super.catch(exception, host);
  }
}
