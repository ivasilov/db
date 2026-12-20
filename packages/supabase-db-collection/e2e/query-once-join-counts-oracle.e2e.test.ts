/**
 * Equality joins count matching child values, regardless of database FK targets.
 * Authority: experimental_queryOnce's result parity contract and SQL-style
 * leftJoin/groupBy/count; docs/collections/supabase-collection.md.
 *
 * A matching FK must let experimental_queryOnce count on the server. When the
 * parent result fits the provider's two-row cap, it must send one aggregate
 * request, including for an empty match. Larger results may page aggregates;
 * fetching individual relationship rows is never the requested optimization.
 * Authority for this request law: the user's grouped-count pushdown request.
 *
 * This finite receiving oracle distinguishes explicit equality from PostgREST
 * embedding. It covers two FK targets and three user filters over one immutable
 * fixture. It does not establish general grouped pushdown, parsed values,
 * collations, concurrent writes, or arbitrary joins.
 * The aggregate-only oracle remains primary for its existing server route.
 */
import { createClient } from '@supabase/supabase-js'
import { count, createCollection, eq } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { inject } from 'vitest'
import { z } from 'zod'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { experimental_queryOnce, supabaseCollectionOptions } from '../src/index'

// A history selects one legal schema and user from the read-only SQL fixture.
// The alternate key permutes parent identities while preserving FK validity.
// A null bookmark distinguishes counting values from counting relationship rows.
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
}
interface Row {
  id: number
  name: string
  count: number
}
interface Observation {
  rows: Array<Row>
  embedded: Array<Row>
  requests: Array<{ path: string; select: string | null }>
}
const histories: Array<History> = [false, true].flatMap((alternate) =>
  ['alice', 'bob', 'nobody'].map((userId) => ({ alternate, userId })),
)

// Batch recomputation uses only the authored input facts. The ON expression
// names id; the backend relationship may instead name alternate_id. Every
// matching parent survives, including parents with zero non-null child values.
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

oracleProperty({
  id: 'supabase.grouped-left-count.relationship',
  law: {
    statement:
      'With a matching FK, experimental_queryOnce computes grouped left counts in server aggregate requests, exactly one when the parent result fits the provider cap. Results follow the explicit equality even when a database FK differs.',
    authority:
      'User request for single-request grouped-count pushdown, clarified 2026-12-20; experimental_queryOnce result parity contract; PostgREST resource embedding foreign-key joins.',
    limits:
      'Six enumerated histories over an immutable four-parent fixture, integer keys, ASCII names, no conversions or concurrent writes. The local provider caps parent results at two rows. The server request law is currently RED; no pushdown implementation is claimed.',
  },
  owns: ['src/query-once.ts#experimental_queryOnce'],
  histories: {
    enumerated: histories,
    states: ['different-fk-target', 'empty-match', 'zero-bookmarks'],
  },
  model: (history: History) => ({
    rows: counts(history, 'id'),
    embedded: counts(history, history.alternate ? 'alternate_id' : 'id'),
  }),
  // The real SDK and PostgREST serve both paths. Capture experimental requests
  // before the direct embedding probe. Batches respect the fixture's row cap.
  // Observations are taken only after each public promise settles.
  driver: async (history: History, observe) => {
    const requests: Array<URL> = []
    const supabase = createClient(
      inject('supabaseUrl'),
      inject('supabaseAnonKey'),
      {
        global: {
          fetch: (input, init) => {
            requests.push(new URL(input instanceof Request ? input.url : input))
            return fetch(input, init)
          },
        },
      },
    )
    const queryClient = new QueryClient()
    const table = history.alternate
      ? 'query_once_alternate_bookmark_tags'
      : 'query_once_bookmark_tags'
    const parent = createCollection(
      supabaseCollectionOptions({
        supabase,
        queryClient,
        tableName: 'query_once_tags',
        keys: ['id'],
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
        schema: z.object({
          id: z.number(),
          tag_id: z.number(),
          bookmark_id: z.number().nullable(),
        }),
      }),
    )
    let primary: unknown
    try {
      const rows = await experimental_queryOnce(
        (q) =>
          q
            .from({ tag: parent })
            .where(({ tag }) => eq(tag.user_id, history.userId))
            .orderBy(({ tag }) => tag.name)
            .leftJoin({ bookmarkTag: child }, ({ tag, bookmarkTag }) =>
              eq(tag.id, bookmarkTag.tag_id),
            )
            .groupBy(({ tag }) => [tag.id, tag.name])
            .select(({ tag, bookmarkTag }) => ({
              id: tag.id,
              name: tag.name,
              count: count(bookmarkTag.bookmark_id),
            })),
        supabase,
      )
      const queryRequests = requests.map((url) => ({
        path: url.pathname,
        select: url.searchParams.get('select'),
      }))
      const embedded: Array<Row> = []
      for (const ids of [
        [1, 2],
        [3, 4],
      ]) {
        const { data, error } = await supabase
          .from('query_once_tags')
          .select(`id,name,counts:${table}!tag_id(count:bookmark_id.count())`)
          .eq('user_id', history.userId)
          .in('id', ids)
          .order('name', { nullsFirst: true })
        if (error) throw error
        for (const row of data as unknown as Array<{
          id: number
          name: string
          counts: Array<{ count: number }>
        }>) {
          // Do not default malformed or absent aggregate objects to zero.
          if (row.counts.length !== 1)
            throw new Error('Expected one embedded aggregate object')
          embedded.push({
            id: row.id,
            name: row.name,
            count: row.counts[0]!.count,
          })
        }
      }
      observe('settlement', {
        // This law judges selected fields; virtual row metadata is owned by
        // core's virtual-row-fields oracle and is outside this comparison.
        rows: rows.map(({ id, name, count: total }) => ({
          id,
          name,
          count: total,
        })),
        embedded,
        // These are only experimental_queryOnce's requests. The direct SDK
        // probe above supplies FK evidence, not evidence of its pushdown.
        requests: queryRequests,
      } satisfies Observation)
      if (rows.length === 0) observe('reach', 'empty-match')
      if (rows.some((row) => row.count === 0))
        observe('reach', 'zero-bookmarks')
      if (
        history.alternate &&
        history.userId === 'alice' &&
        embedded.length > 0
      )
        observe('reach', 'different-fk-target')
    } catch (error) {
      primary = error
      throw error
    } finally {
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
    }
  },
  // Ignore ordering among equal names, while retaining name order separately.
  // Full arrays preserve duplicate or missing groups and every projected count.
  check: (history, trace, reference) => {
    const settled = trace.filter((entry) => entry.checkpoint === 'settlement')
    const actual = settled[0]?.value as Observation | undefined
    if (settled.length !== 1 || !actual)
      return violation('settlement', 'missing observation', 'equality counts')
    if (!history.alternate) {
      // Request behavior is the primary acceptance criterion. A correct local
      // count must fail this check. Paging is owed only beyond the server cap.
      const expectedRequests = Math.max(1, Math.ceil(reference.rows.length / 2))
      if (
        actual.requests.length !== expectedRequests ||
        actual.requests.some(
          ({ path, select }) =>
            path !== '/rest/v1/query_once_tags' ||
            !select?.includes('.count()') ||
            select.includes('*'),
        )
      )
        return violation(
          'settlement',
          'experimental_queryOnce must request server counts without relationship rows',
          'server count pushdown',
          {
            expected: { requests: expectedRequests, select: 'server count' },
            actual: actual.requests,
          },
        )
    }
    const canonical = (rows: Array<Row>) =>
      JSON.stringify([...rows].sort((a, b) => a.id - b.id))
    if (canonical(actual.rows) !== canonical(reference.rows))
      return violation(
        'settlement',
        'counts differ from explicit equality',
        'equality counts',
        { actual: actual.rows, expected: reference.rows },
      )
    if (canonical(actual.embedded) !== canonical(reference.embedded))
      return violation(
        'settlement',
        'embedded counts differ from FK target',
        'relationship counts',
      )
    const names = actual.rows.map((row) => row.name)
    if (JSON.stringify(names) !== JSON.stringify([...names].sort()))
      return violation('settlement', 'name order changed', 'ordering')
    if (
      history.alternate &&
      (actual.requests.length < (reference.rows.length ? 2 : 1) ||
        actual.requests.some(({ select }) => select !== '*'))
    )
      return violation(
        'settlement',
        'unsupported relationship left the Collection path',
        'fallback route',
      )
    return pass
  },
  calibrations: [
    {
      name: 'guessing the relationship cannot replace the explicit equality',
      history: { enumerated: 3 },
      law: 'equality counts',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint !== 'settlement'
            ? entry
            : {
                ...entry,
                value: {
                  ...(entry.value as Observation),
                  rows: (entry.value as Observation).embedded,
                },
              },
        ),
    },
  ],
})
