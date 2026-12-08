import {
  createCronZohoDispatchHandler,
  type CronDispatchHandlerOptions,
} from '../../../../../lib/api/cron-zoho-dispatch-handler.ts';

/**
 * Creates the route handler for the scheduled Zoho outbox dispatcher.
 * Accepts optional dependency overrides for isolated testing.
 */
export function createCronZohoDispatchRoute(dependencies: Partial<CronDispatchHandlerOptions> = {}) {
  const handler = createCronZohoDispatchHandler(dependencies);
  return handler;
}

// Route segment config: allow up to 60s runtime for batch processing
export const maxDuration = 60;

const defaultHandler = createCronZohoDispatchRoute();

// Vercel Cron sends GET requests to scheduled endpoints
export const GET = defaultHandler;

// Also allow POST for manual triggers or webhook schedulers
export const POST = defaultHandler;

