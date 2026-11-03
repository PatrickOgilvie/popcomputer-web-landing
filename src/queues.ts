import { Schema as S } from 'effect'
import { queue } from '@popcomputer/web/effect'

/**
 * Each new lead, for the queue consumer that emails the owner: only its id,
 * so the message holds nothing personal. The form's action sends through it
 * and src/worker.ts consumes it, each by the same schema.
 */
export const leadEmails = queue('LEAD_EMAILS', S.Struct({ leadId: S.String }))
