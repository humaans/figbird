/**
 * Per-tab simulated user selection stored in sessionStorage.
 * Opening two browser windows side by side lets each tab act as a different
 * teammate when commenting, reacting, or creating issues.
 */

import { useSyncExternalStore } from 'react'

const STORAGE_KEY = 'figbird-demo:userId'
const DEFAULT_USER_ID = 1

function readInitialUserId(): number {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw != null) {
      const parsed = Number(raw)
      if (Number.isInteger(parsed) && parsed > 0) return parsed
    }
  } catch {
    // sessionStorage can be unavailable in restricted contexts.
  }
  return DEFAULT_USER_ID
}

let currentUserId = readInitialUserId()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setCurrentUserId(id: number) {
  if (id === currentUserId) return
  currentUserId = id
  try {
    sessionStorage.setItem(STORAGE_KEY, String(id))
  } catch {
    // Ignore storage write errors.
  }
  for (const listener of listeners) listener()
}

export function useCurrentUserId(): number {
  return useSyncExternalStore(subscribe, () => currentUserId)
}
