import test from 'ava'
import { QueryLifetime } from '../lib/core/queryLifetime.js'
import { BoundaryFailures } from '../lib/core/renderReadLease.js'
import { TestClock } from './clock.js'

test('QueryLifetime: re-arming a cleared failed-read retry stays disarmed until its own microtask', async t => {
  const lifetime = new QueryLifetime<() => void, { staleTime: number }, string>(
    new TestClock(),
    new BoundaryFailures(),
    () => {},
  )

  // Arm entry #1 (queues microtask M1), then clear and re-arm entry #2 (queues M2)
  // before M1 runs — e.g. from an earlier microtask in the same drain.
  lifetime.armFailedReadRetry('k', 'first')
  lifetime.clearFailedReadRetry('k')
  let armedWhenM1Ran: boolean | undefined
  queueMicrotask(() => {
    // Runs right after M1 (queued before M2): entry #2 must NOT have been armed by M1.
    armedWhenM1Ran = lifetime.consumeFailedReadRetry('k')
  })
  lifetime.armFailedReadRetry('k', 'second')

  await Promise.resolve()
  t.false(armedWhenM1Ran, 'stale microtask from cleared retry entry must not arm the new entry')
  await Promise.resolve()
  t.true(lifetime.consumeFailedReadRetry('k'), 'new retry entry arms on its own microtask')
})

test('QueryLifetime: observeFailure skips deferred callback after reset()', async t => {
  const lifetime = new QueryLifetime<() => void, { staleTime: number }, string>(
    new TestClock(),
    new BoundaryFailures(),
    () => {},
  )

  let unownedCalled = false
  lifetime.observeFailure('k', 'v', {
    stillFailed: () => true,
    onUnowned: () => {
      unownedCalled = true
    },
  })
  lifetime.reset()
  await Promise.resolve()

  t.false(unownedCalled, 'reset() must invalidate pending observeFailure microtasks')
})
