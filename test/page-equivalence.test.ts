import assert from 'node:assert/strict'
import test from 'ava'
import { createSchema, FeathersAdapter, Figbird, service } from '../lib/index.js'
import { TestClock } from './clock.js'
import { mockFeathers } from './helpers.js'

type Row = { id: number; active: boolean; rank: number; updatedAt: number }
const schema = createSchema({ services: { items: service<{ item: Row }>() } })
const ids = [1, 2, 3, 4]
const actions = ['touch', 'front', 'back', 'toggle', 'enter', 'leave', 'delete', 'idOnly'] as const
type Edit = { id: number; action: (typeof actions)[number] }
type Page = readonly [skip: number, limit: number]
const first: Page = [0, 2]
const offset: Page = [1, 2]
const count: Page = [0, 0]
const layouts: Record<string, Page[]> = {
  first: [first],
  offset: [offset],
  count: [count],
  together: [first, offset, count, [0, 6]],
}

function removes({ action }: Edit) {
  return action === 'delete' || action === 'idOnly'
}

async function check(pages: Page[], edits: Edit[], warm: boolean, split: boolean) {
  const rows = new Map<number, Row>()
  for (const id of ids) rows.set(id, { id, active: id !== 4, rank: id, updatedAt: 1 })
  const feathers = mockFeathers(
    { items: { data: Object.fromEntries(rows) } },
    { queryAwareFind: true },
  )
  const items = feathers.service('items')
  const clock = new TestClock()
  const client = new Figbird({ schema, adapter: new FeathersAdapter(feathers), clock })
  try {
    if (warm) {
      client.query(client.q.items.all()).subscribe(() => {})
      await clock.advance(0)
    }
    const q = client.q.items.where({ active: true }).orderBy('rank').orderBy('id')
    const windows = pages.map(([skip, limit]) => ({
      skip,
      limit,
      ref: client.query((skip ? q.skip(skip) : q).limit(limit)),
    }))
    for (const { ref } of windows) ref.subscribe(() => {})
    await clock.advance(0)

    for (const edit of edits) {
      const { id, action } = edit
      const old = rows.get(id)!
      const next = { ...old, updatedAt: old.updatedAt + 1 }
      if (action === 'front' || action === 'enter') next.rank = -id
      if (action === 'back') next.rank = 10 + id
      if (action === 'toggle') next.active = !old.active
      if (action === 'enter') next.active = true
      if (action === 'leave') next.active = false
      if (removes(edit)) {
        rows.delete(id)
        delete items.data[id]
        items.emit('removed', action === 'idOnly' ? { id } : next)
      } else {
        rows.set(id, next)
        items.data[id] = next
        items.emit('patched', next)
      }
      if (split) await clock.advance(3_000)
    }
    await clock.advance(15_000)

    // Compute a fresh answer without using the store's predicates or forcing a final read.
    const expected = [...rows.values()]
      .filter(row => row.active)
      .sort((a, b) => a.rank - b.rank || a.id - b.id)
    for (const { skip, limit, ref } of windows) {
      const state = ref.getSnapshot()
      const label = JSON.stringify({ edits, warm, split, skip, limit })
      assert.equal(state.status, 'success', label)
      assert.equal(state.isFetching, false, label)
      assert.equal(state.error, null, label)
      assert.deepEqual(state.data, expected.slice(skip, skip + limit), label)
      assert.equal(ref.rootMetadata().total, expected.length, label)
    }
  } finally {
    client.dispose()
  }
}

// Exercise the same legal edit pairs with and without a complete sibling list,
// delivered in one batch or with enough time to settle between changes.
const edits = ids.flatMap(id => actions.map(action => ({ id, action })))
for (const [name, pages] of Object.entries(layouts)) {
  test.serial(`pages agree with a fresh server answer after two changes (${name})`, async t => {
    let cases = 0
    for (const a of edits) {
      const pairs = edits.filter(b => a.id !== b.id || !removes(a))
      for (const warm of [false, true]) {
        for (const split of [false, true]) {
          await Promise.all(pairs.map(b => check(pages, [a, b], warm, split)))
          cases += pairs.length
        }
      }
    }
    t.is(cases, 3_840)
  })
}
