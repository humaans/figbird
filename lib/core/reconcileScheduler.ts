import { systemClock, type Clock, type ClockTimer } from './clock.js'
import type { TraceCause } from './events.js'

type Request = {
  force: boolean
  causes: readonly TraceCause[] | undefined
} & ({ kind: 'pending' | 'hidden' } | { kind: 'cooldown'; eligibleAt: number })

interface Entry {
  lastAt: number | undefined
  request: Request | undefined
}

type Decision = 'inactive' | 'deferred-hidden' | 'fetch-now' | 'coalesced'

export type ReconcilePreparation =
  | { kind: 'local'; changed: boolean }
  /** Another query's request now out will answer it; the host requests it again then. */
  | { kind: 'wait' }
  | { kind: 'missing' | 'inactive' | 'hidden' | 'network' }

interface SchedulerHost {
  prepare(queryId: string, force: boolean): ReconcilePreparation
  notify(queryId: string): void
  fetch(queryId: string, causes: readonly TraceCause[] | undefined): void
  pendingChanged(queryId: string, pending: boolean): void
  decision(queryId: string, decision: Decision, causes: readonly TraceCause[] | undefined): void
  merge(
    left: readonly TraceCause[] | undefined,
    right: readonly TraceCause[] | undefined,
  ): readonly TraceCause[] | undefined
}

/**
 * Owns outstanding reconciliations and cooldowns; the store owns how queries resolve.
 * It only schedules. Whoever learns that a query's rows may have stopped matching the
 * server records that with the coverage ledger when it happens, so a reconcile sent
 * later, after a cooldown or a hidden tab, is still dated to its cause.
 */
export class ReconcileScheduler {
  readonly #clock: Clock
  readonly #entries = new Map<string, Entry>()
  readonly #host: SchedulerHost
  readonly #cooldown: number
  #timer: ClockTimer | undefined
  #timerAt = Infinity

  constructor(cooldown: number, host: SchedulerHost, clock: Clock = systemClock) {
    this.#clock = clock
    this.#cooldown = cooldown
    this.#host = host
  }

  isPending(queryId: string): boolean {
    const request = this.#entries.get(queryId)?.request
    return request !== undefined && request.kind !== 'cooldown'
  }

  /** Whether the query owes a reconcile, including one waiting out its cooldown. */
  isOwed(queryId: string): boolean {
    return this.#entries.get(queryId)?.request !== undefined
  }

  /**
   * Record that a query owes a reconcile. One already owed keeps its own timing:
   * a hidden deferral still drains on visible, a cooldown still fires its trailing edge.
   */
  markPending(queryId: string): void {
    const entry = this.#entries.get(queryId)
    if (entry?.request) return
    this.#set(queryId, {
      lastAt: entry?.lastAt,
      request: { kind: 'pending', force: false, causes: undefined },
    })
  }

  request(
    queryId: string,
    { force = false, causes }: { force?: boolean; causes?: readonly TraceCause[] } = {},
  ): void {
    const entry = this.#entries.get(queryId)
    const merged = this.#host.merge(entry?.request?.causes, causes)
    force ||= entry?.request?.force ?? false
    const prepared = this.#host.prepare(queryId, force)
    if (prepared.kind === 'missing' || prepared.kind === 'local') {
      this.forget(queryId)
      if (prepared.kind === 'local' && prepared.changed) this.#host.notify(queryId)
      return
    }
    const disposition = prepared.kind
    if (disposition === 'wait') {
      this.#set(queryId, {
        lastAt: entry?.lastAt,
        request: { kind: 'pending', force, causes: merged },
      })
      this.#host.decision(queryId, 'coalesced', merged)
    } else if (disposition === 'inactive' || disposition === 'hidden') {
      this.#set(queryId, {
        lastAt: entry?.lastAt,
        request: {
          kind: disposition === 'hidden' ? 'hidden' : 'pending',
          force,
          causes: merged,
        },
      })
      this.#host.decision(
        queryId,
        disposition === 'hidden' ? 'deferred-hidden' : 'inactive',
        merged,
      )
    } else {
      const now = this.#clock.now()
      const eligibleAt = (entry?.lastAt ?? -Infinity) + this.#cooldown
      if (this.#cooldown <= 0 || now >= eligibleAt) {
        this.#set(queryId, { lastAt: now, request: undefined })
        this.#host.decision(queryId, 'fetch-now', merged)
        this.#host.fetch(queryId, merged)
      } else {
        this.#set(queryId, {
          lastAt: entry?.lastAt,
          request: { kind: 'cooldown', eligibleAt, force, causes: merged },
        })
        this.#host.decision(queryId, 'coalesced', causes)
        this.#schedule(eligibleAt)
      }
    }
  }

  /** A dispatched fetch consumes pending work but retains its cooldown history. */
  settle(queryId: string): void {
    const entry = this.#entries.get(queryId)
    if (entry?.lastAt === undefined) this.forget(queryId)
    else this.#set(queryId, { lastAt: entry.lastAt, request: undefined })
  }

  drainHidden(): Set<string> {
    const ids = [...this.#entries]
      .filter(([, entry]) => entry.request?.kind === 'hidden')
      .map(([id]) => id)
    for (const id of ids) this.request(id)
    return new Set(ids)
  }

  forget(queryId: string): void {
    const pending = this.isPending(queryId)
    this.#entries.delete(queryId)
    if (pending) this.#host.pendingChanged(queryId, false)
  }

  dispose(): void {
    if (this.#timer !== undefined) this.#timer.cancel()
    this.#timer = undefined
    this.#timerAt = Infinity
    this.#entries.clear()
  }

  #set(queryId: string, entry: Entry): void {
    const previous = this.isPending(queryId)
    this.#entries.set(queryId, entry)
    const pending = this.isPending(queryId)
    if (previous !== pending) this.#host.pendingChanged(queryId, pending)
  }

  #schedule(next: number): void {
    if (next >= this.#timerAt) return
    if (this.#timer !== undefined) this.#timer.cancel()
    this.#timerAt = next
    this.#timer = this.#clock.setTimeout(
      () => {
        this.#timer = undefined
        this.#timerAt = Infinity
        const now = this.#clock.now()
        const due = [...this.#entries].filter(
          ([, entry]) => entry.request?.kind === 'cooldown' && entry.request.eligibleAt <= now,
        )
        for (const [id, entry] of due) {
          if (this.#entries.get(id) === entry) this.request(id)
        }
        let next = Infinity
        for (const { request } of this.#entries.values()) {
          if (request?.kind === 'cooldown') next = Math.min(next, request.eligibleAt)
        }
        this.#schedule(next)
      },
      Math.max(0, next - this.#clock.now()),
    )
    this.#timer.unref()
  }
}
