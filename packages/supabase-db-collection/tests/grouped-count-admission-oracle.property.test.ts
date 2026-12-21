/**
 * The grouped-count optimizer admits only the documented parent-grouped,
 * single-left-join count language. Admission is checked at groupedCount's
 * return; accepted reads are compared at settlement with a batch count model.
 *
 * groupedCount(parentGroupedLeftCount, client) // → promise of server counts
 * groupedCount(unsupportedQueryIR, client) // → undefined, without a request
 *
 * Authority: docs/collections/supabase-collection.md#grouped-left-join-counts
 * and ivasilov's 2026-12-20 decision to use the database FK without metadata.
 * An unsupported expression must decline before constructing a server request,
 * including when another expression in the same select is a valid count.
 *
 * The history grammar names a supported form or one excluded language form.
 * The driver constructs typed IR, including forms whose validation belongs to
 * core after this optimizer declines. The model uses the grammar's disjoint
 * forms, never the production guards or rendered request. Independent fixtures
 * evaluate the small PostgREST column/count/order/page language for admitted
 * calls. This is a component check, not evidence of provider SQL semantics:
 * e2e/query-once-join-counts-oracle.e2e.test.ts supplies the real SDK/PostgREST
 * receiving checks, including zero counts and missing-FK errors.
 *
 * Limits: three finite parents, integer identities and ASCII names. The model
 * covers optimizer admission and selected values, not core validation errors,
 * Collection fallback scheduling, arbitrary SQL types or backend concurrency.
 */
import { createClient } from '@supabase/supabase-js'
import {
  IR,
  Query,
  count,
  createCollection,
  eq,
  localOnlyCollectionOptions,
} from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { z } from 'zod'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { supabaseCollectionOptions } from '../src/db'
import { groupedCount } from '../src/grouped-count'
import type { BaseQueryBuilder } from '@tanstack/db'

const variants = [
  'supported',
  'supported unordered',
  'supported key order',
  'supported second order',
  'supported count only',
  'supported wrapped filter',
  'supported unset clause',
  'malformed empty count',
  'malformed repeated count',
  'malformed text count',
  'no group',
  'no select',
  'no aggregate',
  'inner',
  'right',
  'two joins',
  'parent subquery',
  'child subquery',
  'local parent',
  'local child',
  'parent client',
  'child client',
  'self join',
  'table identifier',
  'child table identifier',
  'parsed parent',
  'parsed child',
  'non equality',
  'compound equality',
  'on value',
  'on missing child',
  'on arity',
  'on nested',
  'on alias',
  'composite key',
  'different key',
  'group child',
  'group value',
  'group lacks key',
  'sum',
  'aggregate arity',
  'parent aggregate',
  'two aggregates',
  'nested select',
  'computed select',
  'ungrouped select',
  'spread',
  'alias path',
  'unsafe alias',
  'unsafe constructor',
  'unsafe prototype',
  'column identifier',
  'child filter',
  'residual filter',
  'computed filter',
  'text range filter',
  'literal filter',
  'child order',
  'computed order',
  'ungrouped order',
  'having',
  'limit',
  'offset',
  'distinct',
  'single result',
  'functional where',
] as const
type Variant = (typeof variants)[number]
interface History {
  variant: Variant
  pageSize: number
  user: 'all' | 'alice' | 'bob' | 'nobody'
  direction: 'asc' | 'desc' | 'custom'
  reverse: boolean
  reverseGroups: boolean
  alias: 'total' | 'items' | 'n'
  counted: 'id' | 'value'
}
function admittedVariant(variant: Variant): boolean {
  return variant.startsWith('supported') || variant.startsWith('malformed')
}
// A provider answer that is not one numeric embedded count per parent breaks
// the aggregate contract, so the read rejects instead of inventing a count.
function malformedVariant(variant: Variant): boolean {
  return variant.startsWith('malformed')
}
interface FixtureParent {
  id: number
  name: string
  user_id: string
}
const parents: Array<FixtureParent> = [
  { id: 1, name: 'Z', user_id: 'alice' },
  { id: 2, name: 'A', user_id: 'alice' },
  { id: 3, name: 'X', user_id: 'bob' },
]
const children = [
  { id: 10, parent_id: 1, value: 7 },
  { id: 11, parent_id: 1, value: 8 },
  { id: 12, parent_id: 1, value: null },
  { id: 13, parent_id: 3, value: 9 },
]
const arbitrary = fc.record({
  variant: fc.constantFrom(...variants),
  pageSize: fc.integer({ min: 1, max: 3 }),
  user: fc.constantFrom(
    'all' as const,
    'alice' as const,
    'bob' as const,
    'nobody' as const,
  ),
  direction: fc.constantFrom(
    'asc' as const,
    'desc' as const,
    'custom' as const,
  ),
  reverse: fc.boolean(),
  reverseGroups: fc.boolean(),
  alias: fc.constantFrom('total' as const, 'items' as const, 'n' as const),
  counted: fc.constantFrom('id' as const, 'value' as const),
})

// Batch evaluation of the authored ledger, with no IR or request inspection.
function reference(history: History) {
  const matching = parents
    .filter((row) => history.user === 'all' || row.user_id === history.user)
    .sort((a, b) => a.name.localeCompare(b.name))
  if (history.direction !== 'asc') matching.reverse()
  if (history.variant === 'supported second order')
    matching.sort((a, b) => {
      const byUser = a.user_id.localeCompare(b.user_id)
      const byName = a.name.localeCompare(b.name)
      return byUser || (history.direction === 'asc' ? byName : -byName)
    })
  if (
    history.variant === 'supported unordered' ||
    history.variant === 'supported key order'
  ) {
    matching.sort((a, b) => a.id - b.id)
    if (
      history.variant === 'supported key order' &&
      history.direction !== 'asc'
    )
      matching.reverse()
  }
  return matching.map((parent) => ({
    ...(history.variant === 'supported count only'
      ? {}
      : {
          id: parent.id,
          name: parent.name,
        }),
    [history.alias]: children.filter(
      (child) =>
        child.parent_id === parent.id && child[history.counted] !== null,
    ).length,
  }))
}

function embeddedCounts(n: number, name: string, variant: Variant) {
  switch (variant) {
    case 'malformed empty count':
      return []
    case 'malformed repeated count':
      return [{ [name]: n }, { [name]: n }]
    case 'malformed text count':
      return [{ [name]: `${n}` }]
    default:
      return [{ [name]: n }]
  }
}

// The controlled provider implements only column projections and an embedded
// column count. It derives wire aliases from the select, independently answers
// filters and offset pages, and rejects anything outside that request language.
function provider(url: URL, pageSize: number, variant: Variant): Response {
  if (url.pathname !== '/rest/v1/parents') throw new Error('Unexpected table')
  const select = url.searchParams.get('select') ?? ''
  const embedded = select.match(
    /(\w+):children!parent_id\((\w+):(id|value)\.count\(\)\)/,
  )
  if (!embedded) throw new Error('Expected embedded child-column count')
  const columns = select
    .slice(0, embedded.index)
    .replace(/,$/, '')
    .split(',')
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^(\w+):(id|name|user_id)$/)
      if (!match) throw new Error('Unexpected projection')
      return { alias: match[1]!, column: match[2]! as keyof FixtureParent }
    })
  const filter = url.searchParams.get('user_id')
  const matching = parents.filter(
    (parent) => filter === null || filter === `eq.${parent.user_id}`,
  )
  const order = (url.searchParams.get('order') ?? '').split(',')
  matching.sort((a, b) => {
    for (const term of order) {
      const [field, direction] = term.split('.')
      if (field !== 'id' && field !== 'name' && field !== 'user_id')
        throw new Error('Unexpected order field')
      const compare = a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0
      if (compare) return direction === 'desc' ? -compare : compare
    }
    return 0
  })
  const offset = Number(url.searchParams.get('offset') ?? 0)
  const limit = Math.min(
    pageSize,
    Number(url.searchParams.get('limit') ?? pageSize),
  )
  const page = matching.slice(offset, offset + limit).map((parent) => ({
    ...Object.fromEntries(
      columns.map(({ alias, column }) => [alias, parent[column]]),
    ),
    [embedded[1]!]: embeddedCounts(
      children.filter(
        (child) =>
          child.parent_id === parent.id &&
          child[embedded[3]! as 'id' | 'value'] !== null,
      ).length,
      embedded[2]!,
      variant,
    ),
  }))
  return new Response(JSON.stringify(page), {
    headers: {
      'content-type': 'application/json',
      'content-range': `${offset}-${offset + page.length - 1}/${matching.length}`,
    },
  })
}

oracleProperty({
  id: 'supabase.grouped-count.admission',
  law: {
    statement:
      'The documented grouped-left-count language produces server aggregate promises; excluded IR forms decline without a request. Accepted results equal the batch column-count model, including all pages and requested ordering.',
    authority:
      'docs/collections/supabase-collection.md#grouped-left-join-counts; grouped-count pushdown request and caller-FK decision by ivasilov (GitHub ivasilov), 2026-12-20.',
    limits:
      'Controlled provider, integer keys and ASCII names; provider SQL and protocol are received separately in e2e/query-once-join-counts-oracle.e2e.test.ts. Core validation after decline is outside this admission law.',
  },
  owns: ['src/grouped-count.ts'],
  histories: {
    arbitrary,
    runs: 40,
    fixedSeeds: [20261220],
    states: variants,
    constructed: [
      ...variants.map((variant) => ({
        name: variant,
        enters: [variant],
        build: (base: History): History => ({
          ...base,
          variant,
          user: 'alice',
        }),
      })),
      // A tie in the first order term must reach the second term, in the
      // direction where the server's key order disagrees with the authored one.
      {
        name: 'supported second order ascending',
        enters: ['supported second order' as const],
        build: (base: History): History => ({
          ...base,
          variant: 'supported second order',
          user: 'alice',
          direction: 'asc',
        }),
      },
    ],
  },
  model: (history: History) => ({
    admitted: admittedVariant(history.variant),
    rejects: malformedVariant(history.variant),
    rows: reference(history),
  }),
  driver: async (history: History, observe) => {
    const requests: Array<string> = []
    const fetcher: typeof fetch = (input) => {
      const url = new URL(input instanceof Request ? input.url : input)
      requests.push(url.toString())
      return Promise.resolve(provider(url, history.pageSize, history.variant))
    }
    const supabase = createClient('http://localhost:54321', 'test-key', {
      global: { fetch: fetcher },
    })
    const other = createClient('http://localhost:54321', 'test-key', {
      global: { fetch: fetcher },
    })
    const queryClient = new QueryClient()
    const parentSchema = z.object({
      id: z.number(),
      name: z.string(),
      user_id: z.string(),
    })
    const childSchema = z.object({
      id: z.number(),
      parent_id: z.number(),
      value: z.number().nullable(),
    })
    const parent = createCollection(
      supabaseCollectionOptions({
        supabase: history.variant === 'parent client' ? other : supabase,
        queryClient,
        tableName:
          history.variant === 'table identifier' ? 'parent-table' : 'parents',
        keys:
          history.variant === 'composite key'
            ? ['id', 'name']
            : history.variant === 'different key'
              ? ['name']
              : ['id'],
        schema: parentSchema,
        parse:
          history.variant === 'parsed parent'
            ? { name: (value) => String(value) }
            : undefined,
      }),
    )
    const child = createCollection(
      supabaseCollectionOptions({
        supabase: history.variant === 'child client' ? other : supabase,
        queryClient,
        tableName:
          history.variant === 'child table identifier'
            ? 'child-table'
            : 'children',
        keys: ['id'],
        schema: childSchema,
        parse:
          history.variant === 'parsed child'
            ? { value: (value) => Number(value) }
            : undefined,
      }),
    )
    const local = createCollection(
      localOnlyCollectionOptions<{ id: number; name: string }>({
        getKey: (row: { id: number; name: string }): string | number => row.id,
      }),
    )
    let driverFailure: unknown
    try {
      const built = new Query()
        .from({ p: parent })
        .leftJoin({ c: child }, ({ p, c }) =>
          history.reverse ? eq(c.parent_id, p.id) : eq(p.id, c.parent_id),
        )
        .groupBy(({ p }) =>
          history.reverseGroups ? [p.name, p.id] : [p.id, p.name],
        )
        .select(({ p, c }) => ({
          id: p.id,
          name: p.name,
          [history.alias]: count(history.counted === 'id' ? c.id : c.value),
        }))
      const ir = (built as unknown as BaseQueryBuilder)._getQuery()
      if (history.user !== 'all')
        ir.where = [
          new IR.Func('eq', [
            new IR.PropRef(['p', 'user_id']),
            new IR.Value(history.user),
          ]),
        ]
      ir.orderBy = [
        {
          expression: new IR.PropRef(['p', 'name']),
          compareOptions:
            history.direction === 'custom'
              ? {
                  direction: 'asc',
                  nulls: 'first',
                  stringSort: 'custom',
                  compare: (a, b) => b.localeCompare(a),
                }
              : {
                  direction: history.direction,
                  nulls: 'first',
                  stringSort: 'lexical',
                },
        },
      ]
      const join = ir.join![0]!
      const aggregate = ir.select![history.alias]
      if (!(aggregate instanceof IR.Aggregate))
        throw new Error('Invalid authored count')
      const parentRef = () => new IR.PropRef(['p', 'id'])
      const childRef = () => new IR.PropRef(['c', 'parent_id'])
      switch (history.variant) {
        case 'supported':
          break
        case 'supported unordered':
          ir.orderBy = undefined
          break
        case 'supported key order':
          ir.orderBy = [
            {
              expression: parentRef(),
              compareOptions: {
                direction:
                  history.direction === 'custom' ? 'desc' : history.direction,
                nulls: 'first',
                stringSort: 'lexical',
              },
            },
          ]
          break
        case 'supported second order':
          ir.groupBy!.push(new IR.PropRef(['p', 'user_id']))
          ir.orderBy.unshift({
            expression: new IR.PropRef(['p', 'user_id']),
            compareOptions: {
              direction: 'asc',
              nulls: 'first',
              stringSort: 'lexical',
            },
          })
          break
        case 'supported count only':
          ir.select = { [history.alias]: aggregate }
          break
        case 'supported wrapped filter':
          ir.where = ir.where?.map((expression) =>
            'expression' in expression
              ? expression
              : { expression, residual: false },
          )
          break
        case 'supported unset clause':
          ir.having = undefined
          ir.fnWhere = undefined
          break
        case 'no group':
          ir.groupBy = undefined
          break
        case 'no select':
          ir.select = undefined
          break
        case 'no aggregate':
          ir.select = { id: parentRef() }
          break
        case 'inner':
          join.type = 'inner'
          break
        case 'right':
          join.type = 'right'
          break
        case 'two joins':
          ir.join = [join, join]
          break
        case 'parent subquery':
          ir.from = new IR.QueryRef({ from: ir.from }, 'p')
          break
        case 'child subquery':
          join.from = new IR.QueryRef({ from: join.from }, 'c')
          break
        case 'local parent':
          ir.from = new IR.CollectionRef(local, 'p')
          break
        case 'local child':
          join.from = new IR.CollectionRef(local, 'c')
          break
        case 'parent client':
        case 'child client':
        case 'table identifier':
        case 'child table identifier':
        case 'parsed parent':
        case 'parsed child':
        case 'composite key':
        case 'different key':
          break
        case 'self join':
          join.from = new IR.CollectionRef(parent, 'c')
          break
        case 'non equality':
          join.on = new IR.Func('gt', [parentRef(), childRef()])
          break
        case 'compound equality':
          join.on = new IR.Func('and', [
            new IR.Func('eq', [parentRef(), childRef()]),
            new IR.Func('eq', [parentRef(), childRef()]),
          ])
          break
        case 'on value':
          join.on = new IR.Func('eq', [new IR.Value(1), childRef()])
          break
        case 'on missing child':
          join.on = new IR.Func('eq', [parentRef(), new IR.Value(1)])
          break
        case 'on arity':
          join.on = new IR.Func('eq', [
            parentRef(),
            childRef(),
            new IR.Value(1),
          ])
          break
        case 'on nested':
          join.on = new IR.Func('eq', [
            new IR.PropRef(['p', 'nested', 'id']),
            childRef(),
          ])
          break
        case 'on alias':
          join.on = new IR.Func('eq', [
            new IR.PropRef(['absent', 'id']),
            childRef(),
          ])
          break
        case 'group child':
          ir.groupBy = [parentRef(), new IR.PropRef(['c', 'id'])]
          ir.select = { id: parentRef(), [history.alias]: aggregate }
          ir.orderBy[0]!.expression = parentRef()
          break
        case 'group value':
          ir.groupBy = [parentRef(), new IR.Value(1)]
          ir.select = { id: parentRef(), [history.alias]: aggregate }
          ir.orderBy[0]!.expression = parentRef()
          break
        case 'group lacks key':
          ir.groupBy = [new IR.PropRef(['p', 'name'])]
          ir.select = {
            name: new IR.PropRef(['p', 'name']),
            [history.alias]: aggregate,
          }
          break
        case 'sum':
          aggregate.name = 'sum'
          break
        case 'aggregate arity':
          aggregate.args.push(childRef())
          break
        case 'parent aggregate':
          aggregate.args = [parentRef()]
          break
        case 'two aggregates':
          ir.select!.extra = aggregate
          break
        case 'nested select':
          ir.select!.nested = { id: parentRef() }
          break
        case 'computed select':
          ir.select!.computed = new IR.Value(1)
          break
        case 'ungrouped select':
          ir.select!.user = new IR.PropRef(['p', 'user_id'])
          break
        case 'spread':
          ir.select!.__SPREAD_SENTINEL__ = new IR.PropRef(['p'])
          break
        case 'alias path':
          ir.select!['a.b'] = parentRef()
          break
        case 'unsafe alias':
          Object.defineProperty(ir.select!, '__proto__', {
            value: parentRef(),
            enumerable: true,
          })
          break
        case 'unsafe constructor':
          Object.defineProperty(ir.select!, 'constructor', {
            value: parentRef(),
            enumerable: true,
          })
          break
        case 'unsafe prototype':
          ir.select!.prototype = parentRef()
          break
        case 'column identifier':
          aggregate.args = [new IR.PropRef(['c', 'bad-field'])]
          break
        case 'child filter':
          ir.where = [new IR.Func('eq', [childRef(), new IR.Value(1)])]
          break
        case 'residual filter':
          ir.where = [
            {
              expression: new IR.Func('eq', [parentRef(), new IR.Value(1)]),
              residual: true,
            },
          ]
          break
        case 'computed filter':
          ir.where = [
            new IR.Func('eq', [
              new IR.Func('upper', [new IR.PropRef(['p', 'name'])]),
              new IR.Value('A'),
            ]),
          ]
          break
        case 'text range filter':
          ir.where = [
            new IR.Func('gt', [
              new IR.PropRef(['p', 'name']),
              new IR.Value('B'),
            ]),
          ]
          break
        case 'literal filter':
          ir.where = [new IR.Value(true)]
          break
        case 'child order':
          ir.orderBy[0]!.expression = childRef()
          break
        case 'computed order':
          ir.orderBy[0]!.expression = new IR.Value(1)
          break
        case 'ungrouped order':
          ir.orderBy[0]!.expression = new IR.PropRef(['p', 'user_id'])
          break
        case 'having':
          ir.having = [new IR.Value(true)]
          break
        case 'limit':
          ir.limit = 1
          break
        case 'offset':
          ir.offset = 1
          break
        case 'distinct':
          ir.distinct = true
          break
        case 'single result':
          ir.singleResult = true
          break
        case 'functional where':
          ir.fnWhere = [() => true]
          break
      }
      let admitted = false
      let value: unknown
      let error: string | undefined
      try {
        const result = groupedCount(ir, supabase)
        admitted = result !== undefined
        value = await result
      } catch (failure) {
        error = String(failure)
      }
      observe('settlement', { admitted, value, error, requests })
      if (
        !error === !malformedVariant(history.variant) &&
        admitted === admittedVariant(history.variant)
      )
        observe('reach', history.variant)
    } catch (failure) {
      driverFailure = failure
    }
    const results = await Promise.allSettled([
      parent.cleanup(),
      child.cleanup(),
      local.cleanup(),
    ])
    queryClient.clear()
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (errors.length)
      throw new AggregateError(
        driverFailure === undefined ? errors : [driverFailure, ...errors],
        'Admission fixture cleanup failed',
        { cause: driverFailure },
      )
    if (driverFailure !== undefined) throw driverFailure
  },
  check: (history, trace, expected) => {
    const actual = trace.find(({ checkpoint }) => checkpoint === 'settlement')
      ?.value as
      | {
          admitted: boolean
          value: unknown
          error?: string
          requests: Array<string>
        }
      | undefined
    if (expected.rejects)
      return actual?.admitted &&
        actual.error?.endsWith(
          'PostgREST did not return one embedded count per parent',
        )
        ? pass
        : violation(
            'settlement',
            'a malformed embedded count must reject the read',
            'aggregate refinement',
            { actual, expected: 'one embedded count per parent' },
          )
    if (
      !actual ||
      actual.error ||
      actual.admitted !== expected.admitted ||
      (!expected.admitted && actual.requests.length)
    )
      return violation(
        'settlement',
        'optimizer admission differs from its input language',
        'admission',
        { actual, expected: { admitted: expected.admitted } },
      )
    if (expected.admitted) {
      // Without an authored order the sorting law allows any permutation.
      const canonical = (rows: Array<unknown>) =>
        rows.map((row) => JSON.stringify(row)).sort()
      const matches =
        history.variant === 'supported unordered' && Array.isArray(actual.value)
          ? JSON.stringify(canonical(actual.value)) ===
            JSON.stringify(canonical(expected.rows))
          : JSON.stringify(actual.value) === JSON.stringify(expected.rows)
      if (!matches)
        return violation(
          'settlement',
          'selected counts differ from the ledger',
          'aggregate refinement',
          { actual: actual.value, expected: expected.rows },
        )
      if (
        actual.requests.length !==
        Math.max(1, Math.ceil(expected.rows.length / history.pageSize))
      )
        return violation(
          'settlement',
          'read complete aggregate pages without trailing probes',
          'aggregate paging',
        )
    }
    return pass
  },
  calibrations: [
    {
      name: 'an excluded expression cannot start a request',
      history: { constructed: 'computed select' },
      law: 'admission',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settlement'
            ? {
                ...entry,
                value: { ...(entry.value as object), admitted: true },
              }
            : entry,
        ),
    },
    {
      name: 'an admitted count cannot drop its output',
      history: { constructed: 'supported' },
      law: 'aggregate refinement',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settlement'
            ? { ...entry, value: { ...(entry.value as object), value: [] } }
            : entry,
        ),
    },
  ],
})
