/**
 * UqabAI Real Estate AI Assistant - Bounded Request Body Reader
 *
 * Enforces a hard byte limit on incoming request bodies before JSON parsing.
 * Defends against oversized payloads that could exhaust memory or CPU.
 *
 * SECURITY INVARIANTS:
 * 1. Content-Length, when present, is checked first for early rejection.
 *    However, Content-Length alone is not trusted — it can be missing, spoofed,
 *    or inaccurate. The streaming byte counter is the authoritative limit.
 * 2. The request body stream reader is always released (via cancel or releaseLock)
 *    to prevent resource leaks, including on error paths.
 * 3. Malformed JSON surfaces a generic 400 error without leaking parser internals.
 */

import { AppError } from './errors.ts';

/**
 * Reads and parses a JSON request body with a hard byte-size limit.
 *
 * @param request - Standard Web API Request object (Next.js App Router compatible).
 * @param maxBytes - Maximum allowed body size in bytes. Bodies exceeding this
 *                   limit cause an immediate HTTP 413 PAYLOAD_TOO_LARGE error.
 * @returns The parsed JSON body.
 *
 * @throws AppError with code PAYLOAD_TOO_LARGE (413) if the body exceeds maxBytes.
 * @throws AppError with code BAD_REQUEST (400) if the body is empty or not valid JSON.
 */
export async function readBoundedJson<T = unknown>(
  request: Request,
  maxBytes: number
): Promise<T> {
  // --- Early rejection via Content-Length header (advisory, not authoritative) ---
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredLength = parseInt(contentLengthHeader, 10);
    if (!Number.isNaN(declaredLength) && declaredLength > maxBytes) {
      throw AppError.payloadTooLarge(
        `Request body of ${declaredLength} bytes exceeds the maximum allowed size of ${maxBytes} bytes.`
      );
    }
  }

  // --- Stream the body with authoritative byte counting ---
  const body = request.body;
  if (!body) {
    throw AppError.badRequest('Request body is empty.');
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        // Cancel the stream to release upstream resources; swallow any cancellation error
        // so reader.cancel() rejection does not turn HTTP 413 into HTTP 400.
        try {
          await reader.cancel('Payload size limit exceeded');
        } catch {
          // Ignore cancellation errors - the stream is already being aborted
        }
        throw AppError.payloadTooLarge(
          `Request body exceeds the maximum allowed size of ${maxBytes} bytes.`
        );
      }

      chunks.push(value);
    }
  } catch (error: unknown) {
    // Re-throw AppErrors (our own 413/400) without wrapping
    if (error instanceof AppError) {
      throw error;
    }
    // Stream read failure → treat as bad request
    throw AppError.badRequest('Failed to read request body.');
  } finally {
    // Ensure the reader lock is always released
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel; ignore
    }
  }

  // --- Handle empty body ---
  if (totalBytes === 0) {
    throw AppError.badRequest('Request body is empty.');
  }

  // --- Decode and parse JSON ---
  const decoder = new TextDecoder();
  const rawText = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('')
    + decoder.decode(); // Flush the decoder

  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw AppError.badRequest('Invalid JSON in request body.');
  }
}

