import test from 'ava'
import { compareScreens } from './replicationScenarios.js'
import { interleave, ReferenceScreen } from './replicationModel.js'

test('every legal schedule appears once, preserving dependencies', t => {
  const paths = [...interleave(['dispatch', 'resolve'], ['remove', 'create'], ['ack'])]
  t.is(paths.length, 30)
  t.is(new Set(paths.map(path => path.join('/'))).size, 30)
  for (const path of paths) {
    t.true(path.indexOf('dispatch') < path.indexOf('resolve'))
    t.true(path.indexOf('remove') < path.indexOf('create'))
  }
})

test('the reference projection restores all three independent edits in every order', t => {
  for (const starts of interleave([1], [2], [3]))
    for (const ends of interleave([1], [2], [3])) {
      const model = new ReferenceScreen()
      for (const id of starts) model.begin(id, { id, patch: { active: false } })
      t.deepEqual(model.page(), { ids: [4], total: 1 })
      model.commit({ id: 1, patch: { rank: 6 } })
      for (const id of ends) model.settle(id)
      t.deepEqual(model.page(0, 2), { ids: [2, 3], total: 4 })
      t.deepEqual(model.page(2, 2), { ids: [4, 1], total: 4 })
      t.deepEqual(model.page(0, Infinity, false), { ids: [1, 2, 3, 4], total: 4 })
    }
})

test('a delete reply only drops the intent even when the ID has been reused', t => {
  const model = new ReferenceScreen()
  const remove = { id: 1, patch: null }
  model.begin(1, remove)
  model.commit(remove)
  model.commit({ id: 1, patch: { updatedAt: 2 } })
  model.settle(1)
  t.is(model.revision, 2)
  t.is(model.visible.find(r => r.id === 1)?.updatedAt, 2)
  t.is(model.page().total, 4)
})

test('live queries converge to the reference screen across every schedule', async t => {
  const { cases, failures } = await compareScreens()
  t.is(cases, 204)
  t.deepEqual(failures, {})
})

for (const protocol of ['stamped', 'legacy', 'successor'] as const)
  test(`the same histories converge with ${protocol} answers in revision mode`, async t => {
    const { cases, failures } = await compareScreens(protocol)
    t.is(cases, 204)
    t.deepEqual(failures, {})
  })
