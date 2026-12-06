/**
 * Global observability UI backed directly by `figbird.events`:
 * - `EventToasts` surfaces unawaited mutation failures and rollbacks (skipping
 *   `isMutationSupersededError` and coalescing multi-op transaction failures).
 * - `ConnectionStatusPill` reflects socket disconnects, reconnects, and query
 *   reconciliation sweeps in the top nav.
 */

import { useEffect, useState } from 'react'
import { isMutationSupersededError } from 'figbird'
import { useFigbird } from '../figbird'

interface ToastItem {
  id: number
  errorRef: Error
  operations: string[]
  optimistic: boolean
  message: string
}

let nextToastId = 1

export function EventToasts() {
  const figbird = useFigbird()
  const [toasts, setToasts] = useState<ToastItem[]>([])

  useEffect(() => {
    const timers = new Map<number, ReturnType<typeof setTimeout>>()

    const dismiss = (id: number) => {
      const timer = timers.get(id)
      if (timer) clearTimeout(timer)
      timers.delete(id)
      setToasts(current => current.filter(toast => toast.id !== id))
    }

    const unsubscribe = figbird.events.subscribe(event => {
      if (event.kind !== 'mutate:error') return
      if (isMutationSupersededError(event.error)) return

      const opLabel = `${event.serviceName}.${event.method}`
      setToasts(current => {
        // Multi-op transactions emit one `mutate:error` per operation with the same
        // Error object — coalesce them into one atomic rollback toast.
        const existing = current.find(toast => toast.errorRef === event.error)
        if (existing) {
          if (existing.operations.includes(opLabel)) return current
          return current.map(toast =>
            toast.id === existing.id
              ? { ...toast, operations: [...toast.operations, opLabel] }
              : toast,
          )
        }

        const id = nextToastId++
        const timer = setTimeout(() => dismiss(id), 5500)
        timers.set(id, timer)
        return [
          ...current.slice(-3),
          {
            id,
            errorRef: event.error,
            operations: [opLabel],
            optimistic: event.optimistic,
            message: event.error.message,
          },
        ]
      })
    })

    return () => {
      unsubscribe()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [figbird])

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
              onClick={() => setToasts(current => current.filter(t => t.id !== toast.id))}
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
