/**
 * Generated requests to every route, from a visitor, Ada and Grace: any
 * method, each path spelled other ways, and bodies, queries and headers a
 * browser or an attacker sends. The app has no accounts, so a person here is
 * a visitor who sent a lead, whose browser holds its `lead` cookie: the only
 * key to the thank-you page's lead. Whatever arrives, each answer keeps the
 * framework's rules (no 500, another site's write refused, an answer that
 * sets a cookie never kept by a shared cache, ...), no one sees another's
 * lead, a refused request writes nothing, and the app's own rules hold: a
 * lead is kept only once Turnstile says a person sent it, each lead kept is
 * queued once, and no request changes or deletes a lead already kept.
 *
 * No table has an owner column, so there is no `strangerWrites` here: no
 * request may change a kept lead, its sender's included, which `untouched`
 * checks.
 *
 * The form comes from the routes: the action takes `form(LeadForm)`, so it
 * is sent fields that pass it, and a new form is fuzzed once it is
 * registered.
 */
import { expect, test } from 'bun:test'
import { Effect, Layer } from 'effect'
import {
  brokenPromises,
  fuzz,
  fuzzRequest,
  fuzzTimeout,
  leaks,
  refusedWrites,
  sendFuzzRequest,
  type FuzzRequest,
  type Refusal,
  type RowsChange,
} from '@popcomputer/web/fuzz'
import { routes } from '../src/app'
import { createDb } from '../src/db'
import { Turnstile } from '../src/leads'
import { paths } from '../src/paths'
import { leads } from '../src/schema'
import { app, landing } from './app'
import { databases } from './databases'

// Text only each person's lead holds: an answer that shows it to anyone else
// leaked it. The thank-you page shows the name, the company and the message.
const canaries = {
  ada: { name: 'canary-ada-7f3a', company: 'canary-ada-co-2b9e', message: 'canary-ada-message-0c51' },
  grace: { name: 'canary-grace-91c2', company: 'canary-grace-co-4d17', message: 'canary-grace-message-5e8d' },
}

const since = new Date(Date.UTC(2026, 0, 1))

/** Each person's lead, already kept and emailed, whose id their browser's `lead` cookie holds. */
const people = {
  ada: { id: 'l-ada', email: 'ada@example.com', teamSize: '1-10', ...canaries.ada },
  grace: { id: 'l-grace', email: 'grace@example.com', teamSize: '51-200', ...canaries.grace },
} as const

type Person = keyof typeof people

const requests = fuzzRequest({
  paths,
  routes,
  // No path has a placeholder.
  params: {},
  people: ['ada', 'grace'],
  // Another's lead named where the app reads none, as someone trying their luck would.
  query: ['lead=l-ada', 'lead=l-grace', 'id=l-ada'],
  fields: ['lead=l-grace', 'id=l-ada'],
})

/** The request as the person's browser sends it: with their `lead` cookie beside any the request carries. */
function asSentBy(sent: FuzzRequest<Person>): FuzzRequest<Person> {
  if (sent.person === null) return sent

  const cookie = [sent.headers.cookie ?? '', `lead=${people[sent.person].id}`].filter((each) => each !== '').join('; ')

  return { ...sent, headers: { ...sent.headers, cookie } }
}

/**
 * Turnstile, standing in: it says a person sent a token of even length, so
 * generated tokens pass about half the time, and it keeps each verdict.
 */
const turnstileKeeping = (verdicts: Array<boolean>) =>
  Layer.succeed(
    Turnstile,
    Turnstile.of({
      verify: ({ token }) =>
        Effect.sync(() => {
          const person = token.length % 2 === 0
          verdicts.push(person)
          return person
        }),
    })
  )

type LeadRow = { readonly id: string; readonly name: string; readonly emailStatus: string }

// One database for every case, and how to empty it as each starts: a new one
// takes several times what a request does. Each case still gets its own queue,
// rate limiter and inbox from landing().
const { database, empty } = await databases.reusable()

/** The two leads every case starts from, as the table holds them. */
const seeded = Object.values(people).map((lead) => ({ ...lead, createdAt: since, emailStatus: 'sent' as const, emailedAt: since }))
const seededRows: ReadonlyArray<LeadRow> = seeded.map((lead) => ({ id: lead.id, name: lead.name, emailStatus: lead.emailStatus })).sort((left, right) => left.id.localeCompare(right.id))

// The seed and the read, prepared once, here: on the test database every
// prepare, bind and run is a trip to workerd, and those are most of what a
// case costs. A case then makes three trips of its own: it empties, seeds, and
// reads what its request left. Drizzle writes the insert, so src/schema.ts
// still types the seed.
const insertSeeded = createDb(database).insert(leads).values(seeded).toSQL()
const seedLeads = [database.prepare(insertSeeded.sql).bind(...insertSeeded.params)]
const readLeads = database.prepare('SELECT id, name, email_status AS emailStatus FROM leads ORDER BY id')

/** Each lead a request kept: rows after it that weren't there before. */
const keptBy = (change: RowsChange<LeadRow>) =>
  change.after.filter((row) => !change.before.some((was) => was.id === row.id)).map((row) => row.id)

/** A lead kept without Turnstile saying a person sent it. */
function keptWithoutPerson(kept: ReadonlyArray<string>, verdicts: ReadonlyArray<boolean>): string[] {
  return kept.length > 0 && !verdicts.includes(true) ? [`kept ${kept.join(', ')} though Turnstile passed no token`] : []
}

/** Each lead kept is queued once, and nothing else is. */
function keptButNotQueued(kept: ReadonlyArray<string>, queued: ReadonlyArray<{ readonly leadId: string }>): string[] {
  const ids = queued.map((message) => message.leadId)

  return JSON.stringify([...ids].sort()) === JSON.stringify([...kept].sort()) ? [] : [`kept ${JSON.stringify(kept)} but queued ${JSON.stringify(ids)}`]
}

/** A lead already kept, changed or deleted by a request: only the queue consumer and the sweep may. */
function untouched(change: RowsChange<LeadRow>): string[] {
  return change.before.flatMap((row) => {
    const now = change.after.find((each) => each.id === row.id)

    if (now === undefined) return [`deleted ${row.id}`]

    return JSON.stringify(now) === JSON.stringify(row) ? [] : [`changed ${row.id} to ${JSON.stringify(now)}`]
  })
}

/**
 * How many cases were answered, rendered a page, kept a lead, were turned
 * away by Turnstile, and showed a person their own lead. An app that
 * refuses everything keeps every rule, so each must happen: a failed
 * form's 303 back keeps nothing, and a thank-you page that never shows a
 * lead leaks none.
 */
const reached = { cases: 0, rendered: 0, kept: 0, turnedAway: 0, ownLeadShown: 0 }

async function send(generated: FuzzRequest<Person>): Promise<Refusal> {
  const sent = asSentBy(generated)
  const verdicts: Array<boolean> = []

  // Emptied as the case starts, not as it ends, so a case that throws leaves the next nothing.
  await empty()
  await database.batch(seedLeads)

  const { env, queued } = await landing(turnstileKeeping(verdicts), database)
  // What the seed just wrote, without asking the database again.
  const before = seededRows
  const answer = await sendFuzzRequest(app, sent, env)

  // A request fetch refuses to make never reaches the Worker.
  if (answer === undefined) return undefined

  const change = { before, after: (await readLeads.all<LeadRow>()).results }
  const kept = keptBy(change)

  reached.cases += 1
  if (answer.response.status === 200) reached.rendered += 1
  if (kept.length > 0) reached.kept += 1
  if (verdicts.includes(false) && kept.length === 0) reached.turnedAway += 1
  if (sent.person !== null && answer.text.includes(canaries[sent.person].message)) reached.ownLeadShown += 1

  const broken = [
    ...brokenPromises(sent, answer),
    ...leaks(sent, answer, { ada: Object.values(canaries.ada), grace: Object.values(canaries.grace) }),
    ...refusedWrites(answer, change),
    ...keptWithoutPerson(kept, verdicts),
    ...keptButNotQueued(kept, queued()),
    ...untouched({ before: change.before, after: change.after.filter((row) => !kept.includes(row.id)) }),
  ]

  return broken.length === 0 ? undefined : `${sent.method} ${sent.path}: ${broken.join('; ')}`
}

test('any request keeps the rules, and the form reaches its action', async () => {
  await fuzz(requests, send, { runs: 200 })

  // A replay runs one case; a full run must have done each.
  if (reached.cases < 100) return

  expect(Object.entries(reached).filter(([, count]) => count === 0).map(([what]) => what)).toEqual([])
}, fuzzTimeout)
