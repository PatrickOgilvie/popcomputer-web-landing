import type { D1Database, EmailMessageBuilder, SendEmail } from '@cloudflare/workers-types'
import { Effect, Layer, Schema as S } from 'effect'
import {
  testBatch,
  testBrowser,
  testEnv,
  testQueue,
  testRateLimiter,
  type TestBindings,
  type TestBrowser,
} from '@popcomputer/web/testing'
import { app } from '../src/app'
import { Turnstile } from '../src/leads'
import { leadEmails } from '../src/queues'
import worker from '../src/worker'
import { databases } from './databases'
import '../src/routes'

export { app }

/** The token the fake Turnstile accepts: any other is a bot's. */
export const personToken = 'a-person-solved-this'

/** Turnstile, standing in: it never leaves the test. */
export const fakeTurnstile = Layer.succeed(
  Turnstile,
  Turnstile.of({ verify: ({ token }) => Effect.succeed(token === personToken) })
)

/**
 * The Worker's bindings, with a new, empty D1 database, a queue that keeps
 * what it's sent, and an owner's inbox that keeps each email, or refuses
 * them all while `inbox.down` holds. Given a `database`, it uses that one
 * as it is: a fuzz property's cases share one and empty it as each starts,
 * since a new database takes several times what a request does.
 */
export async function landing(layer: Layer.Layer<never> = Layer.empty, database?: D1Database) {
  const inbox = { emails: [] as Array<EmailMessageBuilder>, down: false }
  const queue = testQueue()
  let delivered = 0

  /** Each message the form queued, in order, as the consumer decodes it. */
  const queued = () => queue.sent().map((body) => S.decodeUnknownSync(leadEmails.schema)(body))

  const ownerEmail = {
    send: async (message: EmailMessageBuilder) => {
      if (inbox.down) throw Object.assign(new Error('Email Service is unavailable.'), { code: 'E_INTERNAL_SERVER_ERROR' })
      inbox.emails.push(message)
      return { messageId: `message-${inbox.emails.length}` }
    },
  }

  const bindings = {
    DB: database ?? (await databases.fresh()),
    TURNSTILE_SECRET: 'test-only-turnstile-secret',
    LEADS_FROM: 'leads@example.com',
    LEADS_TO: 'owner@example.com',
    LEAD_LIMITER: testRateLimiter({ limit: 5, period: 60 }),
    LEAD_EMAILS: queue,
    // SAFETY: the app only ever calls send on the binding.
    OWNER_EMAIL: ownerEmail as unknown as SendEmail,
    ENVIRONMENT: 'test' as const,
  }
  const env = testEnv(Layer.merge(fakeTurnstile, layer), bindings)

  /**
   * Runs the queue consumer, as Cloudflare would, over the messages given,
   * or else over those the form queued since the last delivery.
   */
  async function deliver(messages: ReadonlyArray<unknown> = queue.sent().slice(delivered)) {
    delivered = queue.sent().length
    const batch = testBatch(messages)
    await worker.queue(batch, env)
    return batch
  }

  return { env, bindings, queued, inbox, deliver }
}

/**
 * The same visitor in a browser that sends no Referer, as one whose privacy
 * settings withhold it does, so a form it posts names no page it came from.
 */
export function withoutReferer(browser: TestBrowser, env: TestBindings): TestBrowser {
  const other = testBrowser(app, env)

  for (const [name, value] of browser.cookies) other.setCookie(name, value)

  return other
}

/** A request as Inertia sends a form: its fields as JSON. */
export function send(method: 'POST' | 'PUT' | 'DELETE', fields: Record<string, unknown> = {}): RequestInit {
  return {
    method,
    headers: { 'X-Inertia': 'true', 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
    body: JSON.stringify(fields),
  }
}

/** A visit to a page, as Inertia makes it. */
export const visit: RequestInit = { headers: { 'X-Inertia': 'true' } }

/** What a person fills in. */
export const grace = {
  name: 'Grace Hopper',
  email: 'Grace@Example.com',
  company: 'Harvard Computation Lab',
  teamSize: '11-50',
  message: 'We ship every Friday and nobody reads the notes.',
  turnstile: personToken,
}
