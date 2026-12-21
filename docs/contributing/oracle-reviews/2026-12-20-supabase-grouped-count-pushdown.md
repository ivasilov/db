# Supabase grouped left-join count pushdown

`experimental_queryOnce` pushes a grouped left-join count to PostgREST aggregates
instead of downloading relationship rows. Planner and reader: `src/grouped-count.ts`.

## Law and authority

For every grouped left join that counts one child column, groups by the single parent key,
and projects, filters and orders only parent columns, the call sends parent aggregate
requests (one when all parents fit the provider cap, otherwise paged) and resolves to
the batch parent/child counts, including parents with no children. Other shapes use
Collection fallback. A missing or ambiguous relationship rejects with the PostgREST error.

Authority: `docs/collections/supabase-collection.md#grouped-left-join-counts`; maintainer
decisions of 2026-12-20 (caller configures the FK, no metadata parameters, errors propagate,
core fallback ordering deferred); `docs/guides/sorting.md` for ordering and ties.

## Design grammar

Gaps in one function passed three, so the parts list and preservation relation
were written before adding histories. Parts: equality and parent key (one-parent group),
group and select expressions (admitted language), parent filters, count semantics (nulls
ignored), paging, local authored comparator. Preservation: accepted admission and
aggregate laws and ordering freedoms (ties, unordered) are kept. The model is not
simplified to match production.

## Reach

Admission oracle: 66 declared states, each with a constructed history (supported and excluded shapes and three
malformed-count shapes), plus one extra ascending second-order construction, fixed seed 20261220, 40 generated histories per
campaign. Real provider: server counts, alternate key, empty match, zero bookmarks, unsupported
clause, compound equality, parsed source, custom order, missing and ambiguous relationship.

## RED

Reproduction commit `d0da78bc` (`test(supabase-db-collection): reproduce missing grouped
count pushdown`) adds the real-provider oracle and its migration on unchanged production. Its
server-pushdown law (`supabase.grouped-left-count.relationship`, checkpoint `settlement`, law
"server count pushdown") fails there: the call downloads relationship rows instead of sending
aggregate requests. After the maintainer's caller-FK decision removed FK metadata, the same oracle
failed 24 of 45 tests on production without the pushdown.

## GREEN

`pnpm gap-report` baselines, seed 20261220: real provider 51 tests, admission 208, existing
aggregate oracles 145 (local stack) and 163 (controlled).

## Mutants and gaps

| Run | Scope | Result |
| --- | --- | --- |
| `fdff3b3cd8c5` | `grouped-count.ts` component, first complete | 193 mutants, 172 killed, 21 gaps |
| `44d05ee65939` | same, after ordering and option work | 193 mutants, 177 killed, 16 gaps |
| `88d380e91549` | same, final | 174 mutants, 173 killed, 1 gap |
| `893678c7abec` | changed lines of `query-once.ts` and `db.ts`, all four oracles | 16 mutants, 16 killed, 0 gaps |

Closing changes: one shared filter option set (removed the redundant `strict`, and the
duplicated `stripAlias` and `localTextRanges` sites); server order by the parent key only
(the authored order is applied locally, so direction and null placement requests were
not a promised observable); malformed embedded count histories; an ascending second-order
construction; the source accessor folded into the existing `supabaseCollection` marker; the real
driver records a throwing construction as an observation.

Open: `grouped-count.ts:M163`. `Array.prototype.sort` treats a comparator result of
`undefined` as a tie, so the mutant is unobservable in JavaScript. No equivalence is
claimed; it needs a maintainer allowance. As of 2026-12-21 the maintainer has made no decision on it, so it stays open. An earlier full run of `query-once.ts` and `db.ts`
hung on `db.ts:M63` (aggregate oracle, code this change did not touch) and was stopped.

## Limits

Immutable fixtures, integer keys, ASCII names, two-row cap, no concurrent writes, no
converted-value pushdown, no general grouped queries. The core fallback descending/custom grouped
ordering bug is deferred to a separate PR and not fixed here. Production size: gzip 8398 to 9312
(+914, +10.9%), Brotli +830 against `b5ced7604`; the feature is new server behavior.
