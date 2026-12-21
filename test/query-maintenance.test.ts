import test from 'ava'
import { explainQueryNode } from '../lib/core/queryClassification.js'
import { compileQueryMaintenance, queryPolicy } from '../lib/core/queryMaintenance.js'
import type { QueryConfig, QueryDescriptor } from '../lib/core/queryTypes.js'
import { compareValues } from '../lib/core/sort.js'

test('adapter operator names cannot turn built-in projections or windows into ordinary reads', t => {
  const options = { localOperators: new Set(['$select', '$limit']) }
  t.true(explainQueryNode({ $select: ['id'] }, options).isProjection)
  t.is(explainQueryNode({ $limit: 1 }, options).class, 'server-window')
})

// Exercise every combination of read, freshness and realtime policy.
test('compiled policies agree across all 1,024 combinations', t => {
  const methods = ['get', 'find'] as const
  const realtimeModes: QueryConfig['realtime'][] = [undefined, 'merge', 'refetch', 'disabled']
  const fetchPolicies: QueryConfig['fetchPolicy'][] = [
    undefined,
    'swr',
    'cache-first',
    'network-only',
  ]
  const queries: Record<string, unknown>[] = [
    {},
    { active: true },
    { $limit: 5 },
    { $skip: 5 },
    { $sort: { id: 1 } },
    { $select: ['id'] },
    { $unknown: true },
    { $or: [{ $select: ['id'] }] },
  ]
  let cases = 0
  for (const method of methods) {
    for (const realtime of realtimeModes) {
      for (const fetchPolicy of fetchPolicies) {
        for (const server of [false, true]) {
          for (const allPages of [false, true]) {
            for (const query of queries) {
              const config: QueryConfig = {
                ...(realtime === undefined ? {} : { realtime }),
                ...(fetchPolicy === undefined ? {} : { fetchPolicy }),
                server,
                allPages,
              }
              const desc: QueryDescriptor =
                method === 'get'
                  ? { method, serviceName: 'notes', resourceId: 1, params: { query } }
                  : { method, serviceName: 'notes', params: { query } }
              const maintenance = compileQueryMaintenance({
                desc,
                config,
                defaultSort: undefined,
                compare: compareValues,
                localOperators: new Set(),
                isDraft: () => false,
                isIdField: field => field === 'id',
                matcher: () => () => true,
              })
              const { classification, isProjection } = maintenance
              const getParams = method === 'get' && Object.keys(query).length > 0
              if (getParams) t.is(classification, 'server-authoritative')
              t.is(
                isProjection,
                server || getParams || '$select' in query || '$unknown' in query || '$or' in query,
              )
              const serverMaintained =
                classification === 'server-window' || classification === 'server-authoritative'
              const fetchOwned =
                realtime === 'refetch' ||
                ((realtime === undefined || realtime === 'merge') &&
                  classification === 'server-authoritative')
              const responseMode =
                realtime === 'disabled'
                  ? 'snapshot'
                  : isProjection
                    ? 'projection'
                    : fetchOwned
                      ? 'fetch-owned'
                      : 'entity'
              const ownsValues =
                realtime === 'disabled' ||
                fetchOwned ||
                fetchPolicy === 'network-only' ||
                isProjection
              const label = JSON.stringify({
                method,
                realtime,
                fetchPolicy,
                server,
                allPages,
                query,
              })
              t.deepEqual(
                queryPolicy(maintenance),
                {
                  canUseIdFilter: !isProjection,
                  filterKeys: Object.keys(query).filter(
                    key => !['$limit', '$skip', '$sort'].includes(key),
                  ),
                  classificationReasons:
                    classification !== 'get'
                      ? explainQueryNode(query, {
                          server,
                          getParams,
                          allPages: method === 'get' || allPages,
                          localOperators: new Set(),
                          snapshot: realtime === 'disabled',
                        }).reasons
                      : [],
                  responseMode,
                  rowSource: ownsValues ? 'values' : 'entities',
                  mergeEvents: realtime === 'merge',
                  replayVisibleEvents:
                    realtime === 'refetch' || fetchPolicy === 'network-only' || serverMaintained,
                  refetchEvents: realtime === 'refetch',
                  realtimeStrategy:
                    realtime === 'disabled'
                      ? 'manual'
                      : realtime === 'refetch' || serverMaintained
                        ? 'refetch'
                        : 'merge',
                },
                label,
              )
              t.is(
                maintenance.matches({}),
                realtime === 'merge' && classification !== 'server-authoritative',
                label,
              )
              cases++
            }
          }
        }
      }
    }
  }
  t.is(cases, 1_024)
})
