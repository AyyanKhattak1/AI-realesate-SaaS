/**
 * UqabAI Real Estate AI Assistant - Application Error Hierarchy
 * 
 * Defines standard structured errors and uniform API error response formatting.
 */

import type { ApiResponseError } from '../../types/api';
import type { ErrorCode } from '../../types/security';

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;

    // Maintain proper prototype chain
    Object.setPrototypeOf(this, AppError.prototype);
  }

  static badRequest(message: string, details?: unknown): AppError {
    return new AppError('BAD_REQUEST', message, 400, details);
  }

  static unauthorized(message = 'Authentication required'): AppError {
    return new AppError('UNAUTHORIZED', message, 401);
  }

  static forbidden(message = 'Access forbidden'): AppError {
    return new AppError('FORBIDDEN', message, 403);
  }

  static notFound(message = 'Resource not found'): AppError {
    return new AppError('NOT_FOUND', message, 404);
  }

  static conflict(message: string): AppError {
    return new AppError('CONFLICT', message, 409);
  }

  static rateLimited(message = 'Rate limit exceeded. Please try again later.'): AppError {
    return new AppError('RATE_LIMITED', message, 429);
  }

  static tenantNotFound(message = 'Agency not found or invalid embed token'): AppError {
    return new AppError('TENANT_NOT_FOUND', message, 404);
  }

  static domainUnauthorized(message = 'Origin domain not authorized for this agency'): AppError {
    return new AppError('DOMAIN_UNAUTHORIZED', message, 403);
  }

  static internal(message = 'An unexpected internal error occurred'): AppError {
    return new AppError('INTERNAL_ERROR', message, 500);
  }

  static payloadTooLarge(message = 'Request payload exceeds maximum allowed size.'): AppError {
    return new AppError('PAYLOAD_TOO_LARGE', message, 413);
  }
}

/**
 * Maps any caught error to a standard ApiResponseError envelope.
 */
export function formatErrorResponse(error: unknown): ApiResponseError {
  if (error instanceof AppError) {
    return {
      success: false,
      error: {
        code: error.code,
        message: error.message,
        details: error.details,
      },
    };
  }

  if (error instanceof Error) {
    return {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: error.message,
      },
    };
  }

  return {
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unknown error occurred',
    },
  };
}

