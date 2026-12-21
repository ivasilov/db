/**
 * experimental_queryOnce counts a grouped left join on PostgREST when grouping
 * identifies each parent. It owns src/query-once.ts#experimental_queryOnce and
 * its grouped-count planner/reader, observed when the public promise settles.
 *
 * experimental_queryOnce(groupedLeftCount, supabase)
 * // → one count request when the parents fit the provider response cap
 * // → aggregate pages for a larger parent result; no relationship rows
 * // → a rejected promise when the relationship is missing or ambiguous
 *
 * The caller must configure the database FK to match the authored equality.
 * A column hint selects a relationship; it cannot validate its target column.
 * Decision by ivasilov (GitHub ivasilov), 2026-12-20: no FK parameter or schema
 * discovery, and propagate provider errors rather than falling back on them.
 *
 * An alternate-key fixture uses the matching alternate-key equality. It must
 * produce different counts from an id equality over the same authored values.
 * The independent batch model counts non-null child values for each matching
 * parent. Duplicate names remain distinct because grouping includes the key.
 *
 * Fixed regressions and two 40-history campaigns vary equality operand order,
 * the parent key, sort direction/comparison, missing relationships, parsing,
 * functional predicates and extra ON terms. Required constructions retain the
 * generated dimensions while forcing each named state. The real SDK fetch
 * recorder captures both requests and JSON responses, including failure bodies.
 *
 * Limits: four read-only parents, integer keys, ASCII names, no concurrent
 * writes, and selected fields only. Unsupported shapes use the Collection
 * fallback. Its descending/custom grouped ordering is deferred to a separate
 * core PR by the same maintainer decision; fallback histories keep ascending
 * order. Descending/custom order remains checked on the new server path.
 */
import { createClient } from '@supabase/supabase-js'
import { and, count, createCollection, eq } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { inject } from 'vitest'
import { z } from 'zod'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { experimental_queryOnce, supabaseCollectionOptions } from '../src/index'

// The fixtures are authored in 00000000000003_query_once_join_counts.sql.
// alternate_id is a permutation, so both FK configurations remain legal.
const tags = [
  { id: 1, alternate_id: 2, name: 'Alpha', user_id: 'alice' },
  { id: 2, alternate_id: 1, name: 'Alpha', user_id: 'alice' },
  { id: 3, alternate_id: 3, name: 'Zero', user_id: 'alice' },
  { id: 4, alternate_id: 4, name: 'Other', user_id: 'bob' },
]
const bookmarks = [
  { tag_id: 1, bookmark_id: 10 },
  { tag_id: 1, bookmark_id: 11 },
  { tag_id: 1, bookmark_id: null },
  { tag_id: 2, bookmark_id: 12 },
  { tag_id: 4, bookmark_id: 13 },
]
interface History {
  alternate: boolean
  userId: string
  missing?: boolean
  ambiguous?: boolean
  direction?: 'asc' | 'desc' | 'custom'
  reverse?: boolean
  functional?: boolean
  extraOn?: boolean
  parsed?: boolean
}
interface Row {
  id: number
  name: string
  count: number
}
interface RequestRecord {
  path: string
  select: string | null
  status: number
  body: unknown
}
interface Observation {
  rows?: unknown
  errorCode?: string
  errorMessage?: string
  requests: Array<RequestRecord>
}

// These named shapes are contractual input choices, not the production
// classifier. Functional clauses, compound ON and conversions require fallback.
function serverRoute(history: History): boolean {
  return !history.functional && !history.extraOn && !history.parsed
}
function supported(base: History): History {
  return {
    ...base,
    missing: false,
    ambiguous: false,
    functional: false,
    extraOn: false,
    parsed: false,
  }
}
const fixed: Array<History> = [false, true].flatMap((alternate) =>
  ['alice', 'bob', 'nobody'].map((userId) => ({ alternate, userId })),
)
const fields = {
  alternate: fc.boolean(),
  userId: fc.constantFrom('alice', 'bob', 'nobody'),
  missing: fc.boolean(),
  ambiguous: fc.constant(false),
  direction: fc.constantFrom(
    'asc' as const,
    'desc' as const,
    'custom' as const,
  ),
  reverse: fc.boolean(),
  functional: fc.boolean(),
  extraOn: fc.boolean(),
  parsed: fc.boolean(),
}
// Construct the allowed combinations instead of filtering away difficult inputs.
// The second family retains the expressly deferred fallback ordering boundary.
const arbitrary = fc.oneof(
  fc.record(
    {
      ...fields,
      functional: fc.constant(false),
      extraOn: fc.constant(false),
      parsed: fc.constant(false),
    },
    { requiredKeys: ['alternate', 'userId'] },
  ),
  fc.record(
    {
      ...fields,
      missing: fc.constant(false),
      direction: fc.constant('asc' as const),
    },
    { requiredKeys: ['alternate', 'userId'] },
  ),
  fc.record(
    {
      ...fields,
      ambiguous: fc.constant(true),
      missing: fc.constant(false),
      functional: fc.constant(false),
      extraOn: fc.constant(false),
      parsed: fc.constant(false),
    },
    { requiredKeys: ['alternate', 'userId', 'ambiguous'] },
  ),
)

// One independent equality/count rule judges every query and fixed regression.
// Empty parents survive the left join and count zero; null values never count.
function counts(history: History, target: 'id' | 'alternate_id'): Array<Row> {
  return tags
    .filter((tag) => tag.user_id === history.userId)
    .map((tag) => ({
      id: tag.id,
      name: tag.name,
      count: bookmarks.filter(
        (bookmark) =>
          bookmark.tag_id === tag[target] && bookmark.bookmark_id !== null,
      ).length,
    }))
}
function errorCode(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : 'unexpected error'
}
function project(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows
  return rows.map((row: unknown) =>
    typeof row === 'object' && row !== null
      ? {
          id: Reflect.get(row, 'id'),
          name: Reflect.get(row, 'name'),
          count: Reflect.get(row, 'count'),
        }
      : row,
  )
}

oracleProperty({
  id: 'supabase.grouped-left-count.relationship',
  law: {
    statement:
      'With a matching database FK, a grouped left count uses aggregate requests, one within the provider cap, and returns the equality/count model result. A missing or ambiguous relationship rejects with the provider error. Unsupported query shapes retain Collection reads.',
    authority:
      'Decisions by ivasilov (GitHub ivasilov), 2026-12-20: caller owns FK setup, no metadata option, propagate provider errors; defer core fallback ordering to a separate PR. Original grouped-count request and docs/collections/supabase-collection.md.',
    limits:
      'Four immutable parents, integer keys, ASCII names, two-row provider cap. No concurrent writes or converted-value pushdown. Fallback histories use ascending order under the explicit core-ordering allowance.',
  },
  owns: [
    'src/query-once.ts#experimental_queryOnce',
    'src/db.ts#collectionSource',
    'src/db.ts#createSupabaseConfig',
  ],
  histories: {
    arbitrary,
    runs: 40,
    fixedSeeds: [20261220],
    fixed: fixed.map((history) => ({ name: JSON.stringify(history), history })),
    states: [
      'server counts',
      'alternate key',
      'empty-match',
      'zero-bookmarks',
      'missing relationship',
      'ambiguous relationship',
      'unsupported clause',
      'compound equality',
      'parsed source',
      'custom order',
    ],
    constructed: [
      {
        name: 'server counts',
        enters: ['server counts'],
        build: (base: History) => ({ ...supported(base), userId: 'alice' }),
      },
      {
        name: 'alternate key',
        enters: ['alternate key'],
        build: (base: History) => ({
          ...supported(base),
          alternate: true,
          userId: 'alice',
        }),
      },
      {
        name: 'empty-match',
        enters: ['empty-match'],
        build: (base: History) => ({ ...supported(base), userId: 'nobody' }),
      },
      {
        name: 'zero-bookmarks',
        enters: ['zero-bookmarks'],
        build: (base: History) => ({ ...supported(base), userId: 'alice' }),
      },
      {
        name: 'missing relationship',
        enters: ['missing relationship'],
        build: (base: History) => ({
          ...supported(base),
          alternate: false,
          missing: true,
          userId: 'alice',
        }),
      },
      {
        name: 'ambiguous relationship',
        enters: ['ambiguous relationship'],
        build: (base: History) => ({
          ...supported(base),
          alternate: false,
          ambiguous: true,
          userId: 'alice',
        }),
      },
      {
        name: 'unsupported clause',
        enters: ['unsupported clause'],
        build: (base: History) => ({
          ...supported(base),
          direction: 'asc' as const,
          functional: true,
          userId: 'alice',
        }),
      },
      {
        name: 'parsed source',
        enters: ['parsed source'],
        build: (base: History) => ({
          ...supported(base),
          direction: 'asc' as const,
          parsed: true,
          userId: 'alice',
        }),
      },
      {
        name: 'compound equality',
        enters: ['compound equality'],
        build: (base: History) => ({
          ...supported(base),
          direction: 'asc' as const,
          extraOn: true,
          userId: 'alice',
        }),
      },
      {
        name: 'custom order',
        enters: ['custom order'],
        build: (base: History) => ({
          ...supported(base),
          direction: 'custom' as const,
          userId: 'alice',
        }),
      },
    ],
  },
  model: (history: History) =>
    counts(history, history.alternate ? 'alternate_id' : 'id'),
  // These are actual experimental_queryOnce calls. The fetch recorder consumes
  // a response clone before releasing it to the SDK, so all recorded JSON has
  // settled at the public promise checkpoint. No direct count probe can make
  // this path appear to have pushed down its own work.
  driver: async (history: History, observe) => {
    const requests: Array<RequestRecord> = []
    const supabase = createClient(
      inject('supabaseUrl'),
      inject('supabaseAnonKey'),
      {
        global: {
          fetch: async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input)
            const response = await fetch(input, init)
            requests.push({
              path: url.pathname,
              select: url.searchParams.get('select'),
              status: response.status,
              body: await response.clone().json(),
            })
            return response
          },
        },
      },
    )
    const queryClient = new QueryClient()
    const table = history.missing
      ? 'e2e_warmup'
      : history.ambiguous
        ? 'query_once_ambiguous_bookmark_tags'
        : history.alternate
          ? 'query_once_alternate_bookmark_tags'
          : 'query_once_bookmark_tags'
    // Constructing a Supabase collection is part of the public path: a thrown
    // construction is an observation, not a harness failure.
    const build = () => {
      const parent = createCollection(
        supabaseCollectionOptions({
          supabase,
          queryClient,
          tableName: 'query_once_tags',
          keys: [history.alternate ? 'alternate_id' : 'id'],
          parse: history.parsed
            ? { name: (value: unknown) => String(value) }
            : undefined,
          schema: z.object({
            id: z.number(),
            alternate_id: z.number(),
            name: z.string(),
            user_id: z.string(),
          }),
        }),
      )
      const child = createCollection(
        supabaseCollectionOptions({
          supabase,
          queryClient,
          tableName: table,
          keys: ['id'],
          // The reused warm-up table has only id; the relationship tables also
          // provide tag_id/bookmark_id. Missing-FK histories count/join id only.
          schema: z.object({
            id: z.number(),
            tag_id: z.number().optional(),
            bookmark_id: z.number().nullable().optional(),
          }),
        }),
      )
      return { parent, child }
    }
    let built: ReturnType<typeof build>
    try {
      built = build()
    } catch (error) {
      observe('settlement', {
        errorMessage: String(error),
        requests: [],
      } satisfies Observation)
      queryClient.clear()
      return
    }
    const { parent, child } = built
    let primary: unknown
    try {
      const rows = await experimental_queryOnce((q) => {
        const base = q
          .from({ tag: parent })
          .where(({ tag }) => eq(tag.user_id, history.userId))
        return (
          history.functional
            ? base.fn.where(({ tag }) => tag.name !== 'missing')
            : base
        )
          .orderBy(
            ({ tag }) => tag.name,
            history.direction === 'custom'
              ? {
                  direction: 'asc',
                  stringSort: 'custom',
                  compare: (a, b) => (a < b ? 1 : a > b ? -1 : 0),
                }
              : (history.direction ?? 'asc'),
          )
          .leftJoin({ bookmarkTag: child }, ({ tag, bookmarkTag }) => {
            const left = history.alternate ? tag.alternate_id : tag.id
            const right = history.missing ? bookmarkTag.id : bookmarkTag.tag_id
            const equality = history.reverse ? eq(right, left) : eq(left, right)
            // Core permits conjunctions of equalities, not arbitrary ON
            // predicates. Repeating the equality preserves the batch result
            // while exercising a legal shape this narrow pushdown excludes.
            return history.extraOn ? and(equality, eq(left, right)) : equality
          })
          .groupBy(({ tag }) =>
            history.alternate
              ? [tag.alternate_id, tag.id, tag.name]
              : [tag.id, tag.name],
          )
          .select(({ tag, bookmarkTag }) => ({
            id: tag.id,
            name: tag.name,
            count: count(
              history.missing ? bookmarkTag.id : bookmarkTag.bookmark_id,
            ),
          }))
      }, supabase)
      observe('settlement', {
        rows: project(rows),
        requests: [...requests],
      } satisfies Observation)
      if (Array.isArray(rows)) {
        if (rows.length === 0) observe('reach', 'empty-match')
        if (rows.some((row) => row.count === 0))
          observe('reach', 'zero-bookmarks')
      }
      const aggregate = requests.some(({ select }) =>
        select?.includes('.count()'),
      )
      if (aggregate) observe('reach', 'server counts')
      if (aggregate && history.alternate) observe('reach', 'alternate key')
      if (history.functional && !aggregate)
        observe('reach', 'unsupported clause')
      if (history.extraOn && !aggregate) observe('reach', 'compound equality')
      if (history.parsed && !aggregate) observe('reach', 'parsed source')
      if (history.direction === 'custom' && aggregate)
        observe('reach', 'custom order')
    } catch (error) {
      primary = error
      const code = errorCode(error)
      observe('settlement', {
        errorCode: code,
        errorMessage: String(error),
        requests: [...requests],
      } satisfies Observation)
      if (code === 'PGRST200' && requests.some(({ status }) => status === 400))
        observe('reach', 'missing relationship')
      if (code === 'PGRST201' && requests.some(({ status }) => status === 300))
        observe('reach', 'ambiguous relationship')
    }
    const cleanup = await Promise.allSettled([
      parent.cleanup(),
      child.cleanup(),
    ])
    queryClient.clear()
    const failures = cleanup.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length)
      throw new AggregateError(
        primary === undefined ? failures : [primary, ...failures],
        'Collection cleanup failed',
        { cause: primary },
      )
  },
  // Request work is judged before values: correct local counts cannot pass.
  // Full arrays retain duplicates and omissions; only order among equal names
  // is ignored for membership. Names are compared separately in declared order.
  check: (history, trace, reference) => {
    const settled = trace.filter((entry) => entry.checkpoint === 'settlement')
    const actual = settled[0]?.value as Observation | undefined
    if (settled.length !== 1 || !actual)
      return violation('settlement', 'missing observation', 'equality counts')
    const aggregateRequests = actual.requests.every(
      ({ path, select }) =>
        path === '/rest/v1/query_once_tags' &&
        !!select?.includes('.count()') &&
        !select.includes('*'),
    )
    if (history.missing || history.ambiguous) {
      const expectedCode = history.missing ? 'PGRST200' : 'PGRST201'
      const expectedStatus = history.missing ? 400 : 300
      if (
        actual.errorCode !== expectedCode ||
        actual.requests.length !== 1 ||
        !aggregateRequests ||
        actual.requests[0]!.status !== expectedStatus
      )
        return violation(
          'settlement',
          'unresolved relationship must reject with the provider error in one request',
          'relationship error',
          { actual, expected: { code: expectedCode, requests: 1 } },
        )
      return pass
    }
    if (actual.errorMessage !== undefined)
      return violation('settlement', actual.errorMessage, 'query succeeds')
    if (serverRoute(history)) {
      const expectedRequests = Math.max(1, Math.ceil(reference.length / 2))
      if (actual.requests.length !== expectedRequests || !aggregateRequests)
        return violation(
          'settlement',
          'request server counts without relationship rows',
          'server count pushdown',
          { actual: actual.requests, expected: { requests: expectedRequests } },
        )
      // Derive generated wire aliases from the request instead of prescribing
      // an implementation-specific alias. Each response carries aggregate
      // objects, including one zero-count object for an unmatched parent.
      for (const request of actual.requests) {
        const aliases = request.select!.match(
          /(\w+):\w+!\w+\((\w+):\w+\.count\(\)\)/,
        )
        if (!aliases || !Array.isArray(request.body))
          return violation(
            'settlement',
            'missing embedded count response',
            'provider response',
          )
        for (const row of request.body as Array<Record<string, unknown>>) {
          const embedded = row[aliases[1]!]
          if (
            !Array.isArray(embedded) ||
            embedded.length !== 1 ||
            typeof embedded[0] !== 'object' ||
            embedded[0] === null ||
            Object.keys(embedded[0]).length !== 1 ||
            typeof Reflect.get(embedded[0], aliases[2]!) !== 'number'
          )
            return violation(
              'settlement',
              'response contains relationship rows or lacks a count',
              'provider response',
            )
        }
      }
    } else if (
      actual.requests.length < (reference.length ? 2 : 1) ||
      actual.requests.some(({ select }) => select !== '*')
    )
      return violation(
        'settlement',
        'unsupported query must retain Collection reads',
        'fallback route',
      )
    if (!Array.isArray(actual.rows))
      return violation(
        'settlement',
        'result must be an array',
        'equality counts',
      )
    const rows = actual.rows as Array<Row>
    const canonical = (values: Array<Row>) =>
      JSON.stringify([...values].sort((a, b) => a.id - b.id))
    if (canonical(rows) !== canonical(reference))
      return violation(
        'settlement',
        'counts differ from the declared equality',
        'equality counts',
        { actual: rows, expected: reference },
      )
    const names = rows.map((row) => row.name)
    const expectedNames = reference.map((row) => row.name).sort()
    if (history.direction === 'desc' || history.direction === 'custom')
      expectedNames.reverse()
    if (JSON.stringify(names) !== JSON.stringify(expectedNames))
      return violation('settlement', 'name order changed', 'ordering', {
        actual: names,
        expected: expectedNames,
      })
    return pass
  },
  calibrations: [
    {
      name: 'local counting cannot satisfy server pushdown',
      history: { constructed: 'server counts' },
      law: 'server count pushdown',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settlement'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Observation),
                  requests: [
                    {
                      path: '/rest/v1/query_once_tags',
                      select: '*',
                      status: 200,
                      body: [],
                    },
                  ],
                },
              }
            : entry,
        ),
    },
    {
      name: 'an alternate-key equality cannot count by id',
      history: { fixed: JSON.stringify(fixed[3]) },
      law: 'equality counts',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settlement'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Observation),
                  rows: counts(fixed[3]!, 'id'),
                },
              }
            : entry,
        ),
    },
    {
      name: 'a missing relationship cannot resolve successfully',
      history: { constructed: 'missing relationship' },
      law: 'relationship error',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settlement'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Observation),
                  errorCode: undefined,
                  rows: [],
                },
              }
            : entry,
        ),
    },
    {
      name: 'custom ordering cannot be ignored',
      history: { constructed: 'custom order' },
      law: 'ordering',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settlement'
            ? {
                ...entry,
                value: {
                  ...(entry.value as Observation),
                  rows: [
                    ...((entry.value as Observation).rows as Array<Row>),
                  ].reverse(),
                },
              }
            : entry,
        ),
    },
  ],
})
