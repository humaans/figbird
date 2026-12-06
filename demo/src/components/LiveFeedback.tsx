/**
 * Global observability UI backed directly by `figbird.events`:
 * - `EventToasts` surfaces unawaited mutation failures and rollbacks (skipping
 *   `isMutationSupersededError` and coalescing multi-op transaction failures).
 * - `ConnectionStatusPill` reflects socket disconnects, reconnects, and query
 *   reconciliation sweeps in the top nav.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { isMutationSupersededError } from 'figbird'
import { useFigbird } from '../figbird'

interface ToastItem {
  id: number
  errorRef: Error
  operations: string[]
  optimistic: boolean
  message: string
}

interface ToastEntry {
  toast: ToastItem
  timer: ReturnType<typeof setTimeout>
}

const MAX_TOASTS = 4
const TOAST_TTL_MS = 5500

let nextToastId = 1

export function EventToasts() {
  const figbird = useFigbird()
  const [toasts, setToasts] = useState<ToastItem[]>([])
  // One insertion-ordered Map owns active toasts and their auto-dismiss timers.
  const entriesRef = useRef<Map<number, ToastEntry>>(new Map())

  const sync = useCallback(() => {
    setToasts([...entriesRef.current.values()].map(entry => entry.toast))
  }, [])

  const dismiss = useCallback(
    (id: number) => {
      const entry = entriesRef.current.get(id)
      if (!entry) return
      clearTimeout(entry.timer)
      entriesRef.current.delete(id)
      sync()
    },
    [sync],
  )

  useEffect(() => {
    const entries = entriesRef.current

    const unsubscribe = figbird.events.subscribe(event => {
      if (event.kind !== 'mutate:error') return
      const error: Error = event.error
      if (isMutationSupersededError(error as unknown)) return

      const opLabel = `${event.serviceName}.${event.method}`
      // Multi-op transactions emit one `mutate:error` per operation with the same
      // Error instance — coalesce them into one atomic rollback toast.
      const existing = [...entries.values()].find(entry => entry.toast.errorRef === error)
      if (existing) {
        if (!existing.toast.operations.includes(opLabel)) {
          existing.toast = {
            ...existing.toast,
            operations: [...existing.toast.operations, opLabel],
          }
          sync()
        }
        return
      }

      while (entries.size >= MAX_TOASTS) {
        const oldestId = entries.keys().next().value
        if (oldestId === undefined) break
        dismiss(oldestId)
      }

      const id = nextToastId++
      entries.set(id, {
        toast: {
          id,
          errorRef: error,
          operations: [opLabel],
          optimistic: event.optimistic,
          message: error.message,
        },
        timer: setTimeout(() => dismiss(id), TOAST_TTL_MS),
      })
      sync()
    })

    return () => {
      unsubscribe()
      for (const entry of entries.values()) clearTimeout(entry.timer)
      entries.clear()
    }
  }, [figbird, dismiss, sync])

  if (toasts.length === 0) return null

  return (
    <div className='toast-stack' role='status' aria-live='polite'>
      {toasts.map(toast => {
        const heading =
          toast.operations.length > 1
            ? `Rolled back transaction (${toast.operations.join(' + ')})`
            : toast.optimistic
              ? `Rolled back ${toast.operations[0]}`
              : `Write failed (${toast.operations[0]})`
        return (
          <div key={toast.id} className='toast'>
            <div className='toast-body'>
              <div className='toast-title'>{heading}</div>
              <div className='toast-message'>{toast.message}</div>
            </div>
            <button
              type='button'
              className='toast-close'
              aria-label='Dismiss notification'
              onClick={() => dismiss(toast.id)}
            >
              ×
            </button>
          </div>
        )
      })}
    </div>
  )
}

type ConnectionBanner =
  | { phase: 'offline'; label: string }
  | { phase: 'reconciling'; label: string }
  | { phase: 'reconnected'; label: string }
  | null

export function ConnectionStatusPill() {
  const figbird = useFigbird()
  const [banner, setBanner] = useState<ConnectionBanner>(null)

  useEffect(() => {
    let clearTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleClear = (delayMs: number) => {
      if (clearTimer) clearTimeout(clearTimer)
      clearTimer = setTimeout(() => {
        clearTimer = null
        setBanner(null)
      }, delayMs)
    }

    const unsubscribe = figbird.events.subscribe(event => {
      if (event.kind === 'connection:disconnected') {
        if (clearTimer) {
          clearTimeout(clearTimer)
          clearTimer = null
        }
        setBanner({
          phase: 'offline',
          label: event.reconnecting ? 'Offline · reconnecting…' : 'Offline',
        })
      } else if (event.kind === 'connection:reconnected') {
        setBanner({ phase: 'reconnected', label: 'Reconnected' })
        scheduleClear(2500)
      } else if (event.kind === 'reconnect:sweep') {
        const count =
          event.queryCount != null
            ? ` ${event.queryCount} quer${event.queryCount === 1 ? 'y' : 'ies'}`
            : ''
        setBanner({
          phase: 'reconciling',
          label:
            event.phase === 'scheduled'
              ? `Reconnected · sweep in ${Math.round(event.delayMs)}ms`
              : `Reconciling${count}…`,
        })
        scheduleClear(2600)
      }
    })

    return () => {
      unsubscribe()
      if (clearTimer) clearTimeout(clearTimer)
    }
  }, [figbird])

  if (!banner) return null

  return <span className={`nav-pill ${banner.phase}`}>{banner.label}</span>
}
