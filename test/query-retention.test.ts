import test from 'ava'
import { QueryRetention } from '../lib/core/queryRetention.js'
import { TestClock } from './clock'

test('retention: an entry retained again by its own expiry waits for the next sweep', async t => {
  for (const duration of [0, 1000]) {
    const clock = new TestClock()
    let sweeps = 0
    const retention: QueryRetention = new QueryRetention(
      duration,
      id => {
        if (++sweeps === 1) retention.retain(id)
      },
      clock,
    )
    retention.retain('a')
    await clock.advance(duration)
    if (duration > 0) t.is(sweeps, 1)
    await clock.advance(duration)
    t.is(sweeps, 2, `gcTime ${duration}`)
    t.is(clock.pendingTimers, 0, `gcTime ${duration}: nothing left scheduled`)

    retention.retain('b')
    retention.dispose()
    t.is(clock.pendingTimers, 0, `gcTime ${duration}: dispose cancels the sweep`)
  }
})

test('retention: retaining during a sweep leaves one timer set for the earliest deadline', async t => {
  const clock = new TestClock()
  const expired: string[] = []
  const retention: QueryRetention = new QueryRetention(
    1000,
    id => {
      expired.push(id)
      if (id === 'a') retention.retain('c')
    },
    clock,
  )
  retention.retain('a')
  await clock.advance(400)
  retention.retain('b')
  await clock.advance(600)
  t.deepEqual(expired, ['a'])
  t.is(clock.pendingTimers, 1)
  await clock.advance(400)
  t.deepEqual(expired, ['a', 'b'], 'the earlier entry is not delayed by the later one')
  await clock.advance(600)
  t.deepEqual(expired, ['a', 'b', 'c'])
  t.is(clock.pendingTimers, 0)
})
