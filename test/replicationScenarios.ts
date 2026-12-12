import { EventEmitter } from 'node:events'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { TestClock } from './clock.js'
import { mockFeathers } from './helpers.js'
import { deferred } from './mutation-test-helpers.js'
import {
  interleave,
  ReferenceScreen,
  row,
  type RecordValue,
  type Step,
} from './replicationModel.js'

const schema = createSchema({ services: { items: service<{ item: RecordValue }>() } })
type Protocol = 'ordinary' | 'legacy' | 'stamped' | 'successor'
function setup(protocol: Protocol) {
  const stamped = protocol === 'stamped' || protocol === 'successor'
  const model = new ReferenceScreen()
  const data = Object.fromEntries(model.server.map(r => [r.id, { ...r }]))
  const io = new EventEmitter()
  const f = Object.assign(mockFeathers({ items: { data } }, { queryAwareFind: true }), { io })
  const items = f.service('items')
  const clock = new TestClock()
  const events = new EventEmitter()
  const commit = (edit: Parameters<typeof model.commit>[0]) => {
    model.commit(edit)
  }
  function emit(event: string, item: unknown, at = model.revision) {
    if (protocol === 'ordinary') items.emit(event, item)
    else
      events.emit(
        event,
        item,
        100,
        stamped ? String(at) : undefined,
        protocol === 'successor' && event === 'patched' ? 'row' : undefined,
      )
  }
  // Capture the cut at dispatch. Responses can be released in either order.
  async function answer(result: Promise<unknown>, at = model.revision) {
    return stamped ? { __figbird: { revision: String(at) }, result: await result } : result
  }
  const transport = Object.assign(events, {
    find: (params: { query?: Record<string, unknown> }) => {
      const query = { ...params.query }
      delete query.__meta
      return answer(items.find({ query }))
    },
    get: (id: number) => answer(items.get(id)),
    remove: (id: number) => answer(items.remove(id), 1),
    patch: (id: number, patch: Partial<RecordValue>) => answer(items.patch(id, patch)),
  })
  const adapter =
    protocol === 'ordinary'
      ? new FeathersAdapter(f)
      : new FeathersAdapter({ io, service: () => transport }, { revisions: true })
  const client = new Figbird({ schema, adapter, clock, reconnectJitter: 0, retryDelay: 0 })
  const q = client.q.items.where({ active: true })
  return { model, client, clock, items, q, io, commit, emit }
}
function snap(ref: {
  getSnapshot(): { data?: readonly RecordValue[] | null; isFetching: boolean; error: Error | null }
  rootMetadata(): { total?: number | undefined }
}) {
  const { data, isFetching, error } = ref.getSnapshot()
  if (isFetching || error) return { isFetching, error: error?.message }
  return { ids: data?.map(r => r.id), total: ref.rootMetadata().total }
}

/** Each case runs a fresh public client. Collect failures by family so that a single
 * counterexample doesn't prevent the remaining schedules from being explored. */
export async function compareScreens(protocol: Protocol = 'ordinary') {
  const failures: Record<string, { count: number; first: unknown }> = {}
  let cases = 0
  function compare(name: string, history: unknown, actual: unknown, expected: unknown) {
    cases++
    if (JSON.stringify(actual) === JSON.stringify(expected)) return
    const group = (failures[name] ??= { count: 0, first: { history, actual, expected } })
    group.count++
  }
  for (const offsets of [
    [0, 2],
    [2, 0],
  ] as const)
    for (const change of ['none', 'add', 'remove', 'promote'])
      for (const notify of [true, false])
        for (const order of interleave<Step>(['left'], ['right'], notify ? ['event'] : [])) {
          const { client, clock, q, items, model, commit, emit } = setup(protocol)
          const gates = [deferred<void>(), deferred<void>()]
          const find = items.find.bind(items)
          let calls = 0
          items.find = async params => {
            const gate = gates[calls++]
            const result = await find(params)
            if (gate) await gate.promise
            return result
          }
          const refs = offsets.map(skip => client.query(q.orderBy('rank').skip(skip).limit(2)))
          refs[0]!.subscribe(() => {})
          await clock.advance(300)
          if (change === 'add') {
            items.data[5] = { ...row(5) }
            commit({ id: 5, patch: {} })
          }
          if (change === 'remove') {
            delete items.data[2]
            commit({ id: 2, patch: null })
          }
          if (change === 'promote') {
            const patch = { rank: -1, updatedAt: 2 }
            items.data[4] = { ...row(4, patch) }
            commit({ id: 4, patch })
          }
          refs[1]!.subscribe(() => {})
          await clock.advance(300)
          for (const step of order) {
            if (step === 'event') {
              if (change === 'add') emit('created', items.data[5])
              if (change === 'remove') emit('removed', row(2))
              if (change === 'promote') emit('patched', items.data[4])
            } else gates[step === 'left' ? 0 : 1]!.resolve()
            await clock.advance(300)
          }
          await clock.advance(10000)
          compare(
            'parallel pages',
            { offsets, change, order, calls },
            refs.map(snap),
            offsets.map(skip => model.page(skip, 2)),
          )
          client.dispose()
        }
  for (const limit of [Infinity, 10, 4, 2, 0])
    for (const refresh of ['refetch', 'service', 'reconnect'])
      for (const late of [false, true]) {
        const { client, clock, q, items, io, model, commit, emit } = setup(protocol)
        const sorted = q.orderBy('rank')
        const list = client.query(limit === Infinity ? sorted.all() : sorted.limit(limit))
        list.subscribe(() => {})
        await clock.advance(300)
        const delayed = row(1, { updatedAt: 2 })
        if (!late) emit('patched', delayed, 0)
        const patch = { active: false, updatedAt: 3 }
        items.data[1] = { ...row(1, patch) }
        commit({ id: 1, patch })
        if (refresh === 'refetch') list.refetch()
        else if (refresh === 'service') client.refetch('items')
        else io.emit('reconnect')
        await clock.advance(300)
        if (late) emit('patched', delayed, 0)
        await clock.advance(10000)
        compare('delayed patch', { limit, refresh, late }, snap(list), model.page(0, limit))
        client.dispose()
      }
  for (const optimistic of [true, false])
    for (const detail of [true, false])
      for (const echo of [true, false])
        for (const order of interleave<Step>(echo ? ['removed', 'created'] : ['created'], [
          'reply',
        ])) {
          const { client, clock, q, items, model, commit, emit } = setup(protocol)
          const list = client.query(q.orderBy('rank').all())
          list.subscribe(() => {})
          await clock.advance(300)
          const get = detail ? client.query(client.q.items.get(1)) : undefined
          get?.subscribe(() => {})
          await clock.advance(300)
          const gate = deferred<RecordValue & Record<string, unknown>>()
          items.remove = () => gate.promise
          const write = (optimistic ? client.m.items : client.m.items.confirmed).remove(1)
          await clock.advance(300)
          const replacement = { ...row(1, { rank: 8, updatedAt: 2 }) }
          items.data[1] = replacement
          commit({ id: 1, patch: null })
          commit({ id: 1, patch: replacement })
          for (const step of order) {
            if (step === 'removed') emit('removed', row(1), 1)
            else if (step === 'created') emit('created', replacement)
            else {
              gate.resolve({ ...row(1) })
              await write
            }
            await clock.advance(300)
          }
          await clock.advance(10000)
          const rows = list.getSnapshot().data
          compare(
            'ID reuse',
            { optimistic, detail, order },
            [
              snap(list),
              rows?.find(r => r.id === 1)?.updatedAt,
              get?.getSnapshot().data?.updatedAt,
            ],
            [model.page(), 2, detail ? 2 : undefined],
          )
          client.dispose()
        }
  for (const shape of ['default', 'all', 'short', 'full', 'sorted'])
    for (const ids of [[1], [1, 2], [2, 1], [2, 4], [4, 2]])
      for (const order of interleave(...ids.map(id => [id]))) {
        const { client, clock, q, items, model } = setup(protocol)
        const list = client.query(
          shape === 'sorted'
            ? q.orderBy('rank').all()
            : shape === 'all'
              ? q.all()
              : shape === 'short'
                ? q.limit(10)
                : shape === 'full'
                  ? q.limit(4)
                  : q,
        )
        list.subscribe(() => {})
        await clock.advance(300)
        const gates = new Map(ids.map(id => [id, deferred<never>()]))
        items.patch = id => gates.get(Number(id))!.promise
        const writes = new Map(
          ids.map(id => {
            model.begin(id, { id, patch: { active: false } })
            return [
              id,
              client.m.items.patch(id, { active: false }).then(
                () => {
                  throw Error('expected rejection')
                },
                e => {
                  if (e.message !== 'rejected') throw e
                },
              ),
            ]
          }),
        )
        await clock.advance(300)
        compare('projection', { shape, ids }, snap(list), model.page())
        for (const id of order) {
          gates.get(id)!.reject(Error('rejected'))
          await writes.get(id)
          model.settle(id)
          await clock.advance(300)
        }
        await clock.advance(10000)
        compare(
          'rollback',
          { shape, ids, order },
          snap(list),
          model.page(0, Infinity, shape === 'sorted'),
        )
        client.dispose()
      }
  return { cases, failures }
}
