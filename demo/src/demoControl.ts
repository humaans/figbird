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

function publish(next: DemoState) {
  if (
    cachedState &&
    cachedState.backgroundEnabled === next.backgroundEnabled &&
    cachedState.latency === next.latency &&
    cachedState.chaosArmed === next.chaosArmed
  ) {
    return
  }
  cachedState = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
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

  // When chaos is armed, refresh shortly after any mutation settles (or poll lightly)
  // so the armed badge clears automatically as soon as the server consumes it.
  useEffect(() => {
    if (!state?.chaosArmed) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const refresh = async () => {
      try {
        const latest = await demoControl.getState()
        if (cancelled || !latest.chaosArmed) return
      } catch {
        if (cancelled) return
      }
      timer = setTimeout(() => void refresh(), 500)
    }
    const unsub = figbird.events.subscribe(event => {
      if (event.kind === 'mutate:error' || event.kind === 'mutate:end') {
        void demoControl.getState().catch(() => {})
      }
    })
    timer = setTimeout(() => void refresh(), 500)
    return () => {
      cancelled = true
      unsub()
      if (timer) clearTimeout(timer)
    }
  }, [state?.chaosArmed])

  return state
}

// Dev-only: expose the instance so you can poke figbird.inspect() / explain()
// from the browser console.
if (import.meta.env.DEV) {
  ;(window as unknown as { figbird: typeof figbird }).figbird = figbird
}
