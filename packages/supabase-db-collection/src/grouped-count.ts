import { IR, makeComparator } from '@tanstack/db'
import { collectionSource, parsedColumns } from './db'
import { fetchAllPages } from './functions'
import {
  isPushable,
  paramsToSearch,
  toPostgrestParams,
} from './postgrest-filters/common'
import type { SupabaseClient } from '@supabase/supabase-js'

// One group must identify one parent row. Callers configure the database FK to
// match the equality; PostgREST resolves the child-column relationship hint.
const CLAUSES = new Set([
  'from',
  'join',
  'groupBy',
  'select',
  'where',
  'orderBy',
])
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z_0-9]*$/

function column(expression: unknown, alias: string): string | undefined {
  if (
    expression instanceof IR.PropRef &&
    expression.path.length === 2 &&
    expression.path[0] === alias &&
    IDENTIFIER.test(expression.path[1]!)
  )
    return expression.path[1]
  return undefined
}

/** A synchronous eligibility check; an accepted query owns its returned promise. */
export function groupedCount(
  ir: IR.QueryIR,
  supabase: SupabaseClient,
): Promise<Array<unknown>> | undefined {
  if (
    Object.entries(ir).some(
      ([key, value]) => value !== undefined && !CLAUSES.has(key),
    ) ||
    ir.from.type !== 'collectionRef' ||
    ir.join?.length !== 1 ||
    !ir.groupBy?.length ||
    !ir.select
  )
    return
  const [join] = ir.join
  if (
    join!.type !== 'left' ||
    join!.from.type !== 'collectionRef' ||
    !(join!.on instanceof IR.Func) ||
    join!.on.name !== 'eq' ||
    join!.on.args.length !== 2
  )
    return
  const parent = collectionSource(ir.from.collection)
  const child = collectionSource(join!.from.collection)
  if (
    !parent ||
    !child ||
    parent.supabase !== supabase ||
    child.supabase !== supabase ||
    parent.tableName === child.tableName ||
    !IDENTIFIER.test(parent.tableName) ||
    !IDENTIFIER.test(child.tableName) ||
    parsedColumns(ir.from.collection)!.size ||
    parsedColumns(join!.from.collection)!.size
  )
    return
  const parentAlias = ir.from.alias
  const childAlias = join!.from.alias
  const [left, right] = join!.on.args
  const parentColumn = column(left, parentAlias) ?? column(right, parentAlias)
  const childColumn = column(left, childAlias) ?? column(right, childAlias)
  if (
    !parentColumn ||
    !childColumn ||
    parent.keys.length !== 1 ||
    parent.keys[0] !== parentColumn
  )
    return
  const groups = ir.groupBy.map((expression) => column(expression, parentAlias))
  if (groups.includes(undefined) || !groups.includes(parentColumn)) return
  const fields = groups as Array<string>
  const selected: Array<{ alias: string; field: string }> = []
  let aggregate: { alias: string; field: string } | undefined
  for (const [alias, expression] of Object.entries(ir.select)) {
    // Core interprets dotted aliases as paths and rejects unsafe path segments.
    // This path only reconstructs a flat object of ordinary selected fields.
    if (
      !IDENTIFIER.test(alias) ||
      ['__proto__', 'prototype', 'constructor'].includes(alias)
    )
      return
    const field = column(expression, parentAlias)
    if (field && fields.includes(field)) selected.push({ alias, field })
    else if (
      expression instanceof IR.Aggregate &&
      expression.name === 'count' &&
      expression.args.length === 1
    ) {
      const counted = column(expression.args[0], childAlias)
      if (!counted || aggregate) return
      aggregate = { alias, field: counted }
    } else return
  }
  if (!aggregate) return

  // Filters belong exclusively to the parent. Residual predicates, parsed
  // columns, and predicates whose comparison is local never reach the server.
  // The same options admit and render a filter, so rendering cannot decline.
  const pushdown = { stripAlias: true, localTextRanges: true }
  const search = new URLSearchParams()
  for (const where of ir.where ?? []) {
    const expression = 'expression' in where ? where.expression : where
    if (
      ('residual' in where && where.residual) ||
      !IR.collectPropRefs(expression).every(
        (ref) => column(ref, parentAlias) !== undefined,
      ) ||
      !isPushable(expression, pushdown)
    )
      return
    for (const [key, value] of paramsToSearch(
      toPostgrestParams(expression, pushdown),
    ))
      search.append(key, value)
  }
  const order = []
  for (const clause of ir.orderBy ?? []) {
    const field = column(clause.expression, parentAlias)
    if (!field || !fields.includes(field)) return
    order.push({ field, compare: makeComparator(clause.compareOptions) })
  }
  // Pages need only a total order, and the parent key is unique. After reading
  // every page, TanStack's comparator restores the requested collation.
  search.set('order', parentColumn)
  const columns = [...new Set(fields)]
  search.set(
    'select',
    [
      ...columns.map((field, index) => `p${index}:${field}`),
      `b:${child.tableName}!${childColumn}(n:${aggregate.field}.count())`,
    ].join(','),
  )
  return readCounts(
    supabase,
    parent.tableName,
    search,
    columns,
    selected,
    aggregate.alias,
    order,
    parentColumn,
  )
}

interface CountRow {
  b: Array<{ n: number }>
  [key: string]: unknown
}

async function readCounts(
  supabase: SupabaseClient,
  table: string,
  search: URLSearchParams,
  columns: Array<string>,
  selected: Array<{ alias: string; field: string }>,
  countAlias: string,
  order: Array<{ field: string; compare: (a: unknown, b: unknown) => number }>,
  parentKey: string,
): Promise<Array<unknown>> {
  const rows = await fetchAllPages<CountRow>(supabase, table, search, {
    offset: 0,
    keys: [parentKey],
  })
  const index = new Map(
    columns.map((field, position) => [field, `p${position}`]),
  )
  rows.sort((a, b) => {
    for (const term of order) {
      const compared = term.compare(
        a[index.get(term.field)!],
        b[index.get(term.field)!],
      )
      if (compared) return compared
    }
    return 0
  })
  return rows.map((row) => {
    if (row.b.length !== 1 || typeof row.b[0]!.n !== 'number')
      throw new Error('PostgREST did not return one embedded count per parent')
    return Object.fromEntries([
      ...selected.map(({ alias, field }) => [alias, row[index.get(field)!]]),
      [countAlias, row.b[0]!.n],
    ])
  })
}
