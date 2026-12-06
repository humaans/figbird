/**
 * Demo-server plumbing — deliberately not figbird. The `_demo` control service
 * lets the demo UI switch the latency profile, toggle the simulated teammate,
 * arm the one-shot chaos switch, and reset the seed. It bypasses figbird
 * because it's control-plane, not data: nothing subscribes to it, and it should
 * not appear in the query inspector.
 */

import { useEffect, useSyncExternalStore } from 'react'
import { feathersClient, figbird } from './figbird'

export type LatencyProfile = 'fast' | 'realistic' | 'slow'

export interface DemoState {
  backgroundEnabled: boolean
  latency: LatencyProfile
  /** One-shot chaos switch: the next (non-internal) mutation on the server fails. */
  chaosArmed: boolean
}

export interface DemoControl {
  getState(): Promise<DemoState>
  set(patch: Partial<DemoState>): Promise<DemoState>
  reset(): Promise<{ ok: boolean }>
}

const demoService = feathersClient.service('_demo') as unknown as {
  find(): Promise<DemoState>
  patch(id: null, data: Partial<DemoState>): Promise<DemoState>
  create(data: { action: 'reset' }): Promise<{ ok: boolean }>
}

let cachedState: DemoState | null = null
const listeners = new Set<() => void>()

// Single module-level watcher so multiple `useDemoState()` consumers (nav pills
// + DemoControls drawer) never duplicate polling timers or event listeners.
let chaosTimer: ReturnType<typeof setTimeout> | null = null
let chaosUnsub: (() => void) | null = null

function stopChaosWatcher() {
  if (chaosTimer !== null) {
    clearTimeout(chaosTimer)
    chaosTimer = null
  }
  if (chaosUnsub !== null) {
    chaosUnsub()
    chaosUnsub = null
  }
}

function syncChaosWatcher() {
  const shouldWatch = Boolean(cachedState?.chaosArmed) && listeners.size > 0
  if (!shouldWatch) {
    stopChaosWatcher()
    return
  }
  if (chaosUnsub !== null) return

  const schedulePoll = () => {
    if (chaosTimer !== null) clearTimeout(chaosTimer)
    chaosTimer = setTimeout(async () => {
      chaosTimer = null
      try {
        await demoControl.getState()
      } catch {
        // Retry on the next tick while chaos remains armed.
      }
      if (Boolean(cachedState?.chaosArmed) && listeners.size > 0) {
        schedulePoll()
      }
    }, 500)
  }

  chaosUnsub = figbird.events.subscribe(event => {
    if (event.kind === 'mutate:error' || event.kind === 'mutate:end') {
      void demoControl.getState().catch(() => {})
    }
  })
  schedulePoll()
}

function publish(next: DemoState) {
  if (
    cachedState &&
    cachedState.backgroundEnabled === next.backgroundEnabled &&
    cachedState.latency === next.latency &&
    cachedState.chaosArmed === next.chaosArmed
  ) {
    syncChaosWatcher()
    return
  }
  cachedState = next
  syncChaosWatcher()
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  syncChaosWatcher()
  return () => {
    listeners.delete(listener)
    syncChaosWatcher()
  }
}

export const demoControl: DemoControl = {
  getState: async () => {
    const next = await demoService.find()
    publish(next)
    return next
  },
  set: async patch => {
    const previous = cachedState
    if (previous) publish({ ...previous, ...patch })
    try {
      const next = await demoService.patch(null, patch)
      publish(next)
      return next
    } catch (error) {
      if (previous) publish(previous)
      throw error
    }
  },
  reset: () => demoService.create({ action: 'reset' }),
}

/** Shared hook so the top nav status pills and DemoControls drawer stay in sync. */
export function useDemoState(): DemoState | null {
  const state = useSyncExternalStore(subscribe, () => cachedState)

  useEffect(() => {
    if (cachedState === null) {
      void demoControl.getState().catch(() => {})
    }
  }, [])

  return state
}

// Dev-only: expose the instance so you can poke figbird.inspect() / explain()
// from the browser console.
if (import.meta.env.DEV) {
  ;(window as unknown as { figbird: typeof figbird }).figbird = figbird
}
