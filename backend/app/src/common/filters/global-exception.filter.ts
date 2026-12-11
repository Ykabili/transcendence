import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { BaseWsExceptionFilter } from '@nestjs/websockets';
import { Prisma } from '../../generated/prisma/client.js';
import { AppException } from '../app.exception.js';

@Catch()
export class CatchEverythingFilter implements ExceptionFilter {

  private readonly wsExceptionFilter = new BaseWsExceptionFilter();

  catch(exception: unknown, host: ArgumentsHost): void {

    // Handle WebSocket exceptions separately.
    if (host.getType() === 'ws') {
      this.wsExceptionFilter.catch(exception, host);
      return;
    }

    const response = host.switchToHttp().getResponse<Response>();
    const prismaCode = this.prismaCode(exception);

    if (prismaCode) {
      if (prismaCode === 'P2002') {
        response
          .status(HttpStatus.CONFLICT)
          .json(
            this.error('CONFLICT', 'A record with this value already exists.'),
          );
        return;
      }

      if (prismaCode === 'P2025') {
        response
          .status(HttpStatus.NOT_FOUND)
          .json(this.error('NOT_FOUND', 'The requested record was not found.'));
        return;
      }

      if (prismaCode === 'P2021') {
        response
          .status(HttpStatus.NOT_FOUND)
          .json(this.error('NOT_FOUND', `The table '${this.prismaTable(exception)}' does not exist in the current database.`));
        return;
      }

      if (prismaCode === 'P2034') {
        response
          .status(HttpStatus.CONFLICT)
          .json(
            this.error(
              'TRANSACTION_CONFLICT',
              'The operation conflicted with another request. Please try again.',
            ),
          );
        return;
      }

      console.error('Unhandled Prisma error: ', { code: prismaCode, exception })
      response
        .status(HttpStatus.INTERNAL_SERVER_ERROR)
        .json(this.error('DATABASE_ERROR', 'An unexpected database error occurred.'));
      return;
    }

    if (exception instanceof AppException) {
      response.status(exception.getStatus()).json(exception.getResponse());
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      response
        .status(status)
        .json(
          this.error(
            this.codeForStatus(status),
            this.message(exception.getResponse()),
          ),
        );
      return;
    }

    response
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json(
        this.error('INTERNAL_SERVER_ERROR', 'An unexpected error occurred.'),
      );
  }

  private error(code: string, message: string) {
    return { error: { code, message } };
  }

  private prismaCode(exception: unknown): string | undefined {
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return exception.code;
    }
    return undefined;
  }

  private prismaTable(exception: unknown): string | undefined {
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      const name = exception.meta?.modelName;
      return typeof name === 'string' ? name : undefined;
    }
    return undefined;
  }

  private message(exceptionResponse: string | object): string {
    if (typeof exceptionResponse === 'string') {
      return exceptionResponse;
    }

    if (
      typeof exceptionResponse === 'object' &&
      exceptionResponse !== null &&
      'message' in exceptionResponse
    ) {
      const message = exceptionResponse.message;

      if (Array.isArray(message)) {
        return message.join(', ');
      }

      if (typeof message === 'string') {
        return message;
      }
    }

    return 'Request failed.';
  }

  private codeForStatus(status: number): string {
    if (status === HttpStatus.BAD_REQUEST) return 'BAD_REQUEST';
    if (status === HttpStatus.PAYLOAD_TOO_LARGE) return 'PAYLOAD_TOO_LARGE';
    if (status === HttpStatus.UNAUTHORIZED) return 'UNAUTHENTICATED';
    if (status === HttpStatus.NOT_FOUND) return 'NOT_FOUND';
    if (status === HttpStatus.CONFLICT) return 'CONFLICT';
    if (status === HttpStatus.FORBIDDEN) return 'FORBIDDEN';
    if (status === HttpStatus.TOO_MANY_REQUESTS)return 'TOO_MANY_ATTEMPTS';
    return 'HTTP_ERROR';
  }
}
