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

const MAX_TOASTS = 4
const TOAST_TTL_MS = 5500

let nextToastId = 1

export function EventToasts() {
  const figbird = useFigbird()
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  const byErrorRef = useRef<Map<Error, number>>(new Map())
  const orderRef = useRef<number[]>([])

  const dismiss = useCallback((id: number) => {
    const timer = timersRef.current.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      timersRef.current.delete(id)
    }
    const idx = orderRef.current.indexOf(id)
    if (idx !== -1) orderRef.current.splice(idx, 1)
    for (const [error, toastId] of byErrorRef.current) {
      if (toastId === id) {
        byErrorRef.current.delete(error)
        break
      }
    }
    setToasts(current => current.filter(toast => toast.id !== id))
  }, [])

  useEffect(() => {
    const timers = timersRef.current
    const byError = byErrorRef.current
    const order = orderRef.current

    const unsubscribe = figbird.events.subscribe(event => {
      if (event.kind !== 'mutate:error') return
      const error: Error = event.error
      if (isMutationSupersededError(error as unknown)) return

      const opLabel = `${event.serviceName}.${event.method}`
      const existingId = byError.get(error)
      if (existingId !== undefined) {
        // Multi-op transactions emit one `mutate:error` per operation with the same
        // Error object — coalesce them into one atomic rollback toast.
        setToasts(current =>
          current.map(toast =>
            toast.id === existingId && !toast.operations.includes(opLabel)
              ? { ...toast, operations: [...toast.operations, opLabel] }
              : toast,
          ),
        )
        return
      }

      while (order.length >= MAX_TOASTS) {
        const oldest = order[0]
        if (oldest === undefined) break
        dismiss(oldest)
      }

      const id = nextToastId++
      byError.set(error, id)
      order.push(id)
      timers.set(
        id,
        setTimeout(() => dismiss(id), TOAST_TTL_MS),
      )

      const nextToast: ToastItem = {
        id,
        errorRef: error,
        operations: [opLabel],
        optimistic: event.optimistic,
        message: error.message,
      }
      setToasts(current => [...current.slice(-(MAX_TOASTS - 1)), nextToast])
    })

    return () => {
      unsubscribe()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      byError.clear()
      order.length = 0
    }
  }, [figbird, dismiss])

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
