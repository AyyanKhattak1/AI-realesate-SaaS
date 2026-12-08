import { z } from 'zod';

/**
 * Shared notification-address contract. Zod 4's practical email validator
 * supplies the local-part rules; this refinement rejects hyphen-edge domain
 * labels, which that Zod regex permits in non-final labels.
 */
const notificationEmailPattern = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

export const notificationEmailSchema = z.string()
  .email()
  .max(320)
  .regex(notificationEmailPattern);
