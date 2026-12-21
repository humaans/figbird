import { CappedBuffer } from './cappedBuffer.js'
import {
  entityKey,
  isFetchedValue,
  type EntityKey,
  type ItemId,
  type ProcessedCacheEvent,
  type ProcessedProjectionEvent,
  type ProcessedServerEvent,
} from './queryTypes.js'
import { sameValue } from './valueEquality.js'

/** Maximum retained events per service while one or more fetches are in flight. */
export const MAX_FETCH_JOURNAL_EVENTS = 1024

interface ServiceJournal {
  events: CappedBuffer<ProcessedCacheEvent>
  nextSequence: number
  activeFetches: Map<number, number>
}

export interface FetchJournalCursor {
  readonly serviceName: string
  readonly id: number
}

export interface FetchJournalSnapshot {
  readonly events: readonly ProcessedCacheEvent[]
  readonly overflowed: boolean
}

/**
 * Bounded event history for responses that race realtime updates.
 *
 * Every fetch receives a cursor into its service's shared journal. If retaining
 * the events needed by one cursor would exceed the limit, only that cursor is
 * marked unsafe. Its response must be discarded and reconciled; newer cursors
 * keep the bounded suffix they need and may still complete normally.
 */
export class FetchEventJournal {
  #services = new Map<string, ServiceJournal>()
  #nextCursorId = 1
  readonly #maxEvents: number

  constructor(maxEvents = MAX_FETCH_JOURNAL_EVENTS) {
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) {
      throw new RangeError('Fetch event journal limit must be a positive safe integer')
    }
    this.#maxEvents = maxEvents
  }

  clear(): void {
    this.#services.clear()
  }

  begin(serviceName: string): FetchJournalCursor {
    let journal = this.#services.get(serviceName)
    if (!journal) {
      journal = {
        events: new CappedBuffer(this.#maxEvents),
        nextSequence: 0,
        activeFetches: new Map(),
      }
      this.#services.set(serviceName, journal)
    }

    const cursor = { serviceName, id: this.#nextCursorId++ }
    journal.activeFetches.set(cursor.id, journal.nextSequence)
    return cursor
  }

  read(cursor: FetchJournalCursor): FetchJournalSnapshot {
    const journal = this.#services.get(cursor.serviceName)
    const activeFetch = journal?.activeFetches.get(cursor.id)
    if (!journal || activeFetch === undefined) {
      return { events: [], overflowed: true }
    }
    const firstSequence = journal.nextSequence - journal.events.length
    const overflowed = activeFetch < firstSequence
    return {
      events: overflowed ? [] : journal.events.toArray().slice(activeFetch - firstSequence),
      overflowed,
    }
  }

  /** Items with events journaled for the service's in-flight fetches to rebase over. */
  journaledItemIds(serviceName: string): Set<EntityKey> {
    const journal = this.#services.get(serviceName)
    return new Set(journal?.events.toArray().map(event => event.itemId))
  }

  end(cursor: FetchJournalCursor): void {
    const journal = this.#services.get(cursor.serviceName)
    if (!journal) return
    journal.activeFetches.delete(cursor.id)
    if (journal.activeFetches.size === 0) {
      this.#services.delete(cursor.serviceName)
    }
  }

  record(events: readonly ProcessedCacheEvent[]): void {
    for (const event of events) {
      // Read values already live in the replica. Only changes, including
      // verified deletions, can affect membership outside a response.
      if (isFetchedValue(event)) continue
      const journal = this.#services.get(event.serviceName)
      if (!journal) continue

      journal.events.push(event)
      journal.nextSequence += 1
    }
  }
}

/** Keep the whole sequence for each row unless the response supersedes its last change. */
export function changesToReplay(
  events: readonly ProcessedCacheEvent[],
  rows: readonly unknown[],
  getId: (row: unknown) => ItemId | undefined,
  isItemStale: (current: unknown, next: unknown) => boolean,
): readonly ProcessedCacheEvent[] {
  if (!events.length) return events
  const latest = new Map<EntityKey, ProcessedCacheEvent>()
  for (const event of events) latest.set(event.itemId, event)
  for (const row of rows) {
    const id = getId(row)
    if (id === undefined) continue
    const key = entityKey(id)
    const event = latest.get(key)
    // A deletion carries the old row's timestamp, not the time of deletion.
    if (event && event.type !== 'removed' && isItemStale(row, event.item)) latest.delete(key)
  }
  return events.filter(event => latest.has(event.itemId))
}

/** A projection owns its fields. Only the last confirmed change for an ID
 * can rule that ID out of the response. A later create starts a new lifetime. */
export function confirmedRemovals(events: readonly ProcessedCacheEvent[]): ProcessedServerEvent[] {
  const removed = new Map<EntityKey, ProcessedServerEvent>()
  for (const event of events) {
    if (event.mode !== 'server') continue
    if (event.type === 'removed') removed.set(event.itemId, event)
    else removed.delete(event.itemId)
  }
  return [...removed.values()]
}

export function overlayProjectionItem(
  responseItem: unknown,
  event: ProcessedProjectionEvent,
): unknown | undefined {
  if (event.type === 'removed') return undefined
  if (
    !responseItem ||
    typeof responseItem !== 'object' ||
    Array.isArray(responseItem) ||
    !event.item ||
    typeof event.item !== 'object' ||
    Array.isArray(event.item)
  ) {
    return responseItem
  }

  const response = responseItem as Record<string, unknown>
  const projected = { ...response }
  const edit = event.item as Record<string, unknown>
  const base = event.previousItem as Record<string, unknown> | null
  for (const key of Object.keys(response)) {
    if (Object.hasOwn(edit, key) && !sameValue(edit[key], base?.[key])) projected[key] = edit[key]
  }
  return projected
}
