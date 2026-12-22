/**
 * Whether each query's rows are as current as the server could make them.
 *
 * A service counts every moment something may have been missed (`seq`). A query
 * records the count its last answer was requested at, and the latest count at which
 * it was asked to check again. It is synced when its answer is not older than either
 * that request or the last time the whole service may have missed changes.
 */
interface ServiceSync {
  seq: number
  /** The count at which the whole service last may have missed changes. */
  trustedFrom: number
  readonly syncedAt: Map<string, number>
  readonly requiredAt: Map<string, number>
}

export class SyncLedger {
  readonly #services = new Map<string, ServiceSync>()

  clear(): void {
    this.#services.clear()
  }

  deleteService(serviceName: string): void {
    this.#services.delete(serviceName)
  }

  forgetQuery(serviceName: string, queryId: string): void {
    const service = this.#services.get(serviceName)
    service?.syncedAt.delete(queryId)
    service?.requiredAt.delete(queryId)
  }

  seq(serviceName: string): number {
    return this.#services.get(serviceName)?.seq ?? 0
  }

  /** Count a moment the whole service may have missed changes (reconnect or `refetch(service)`). */
  invalidateService(serviceName: string): void {
    const service = this.#ensure(serviceName)
    service.seq += 1
    service.trustedFrom = service.seq
  }

  /** Count a moment one query's rows may have stopped matching the server. */
  requireQuery(serviceName: string, queryId: string): void {
    const service = this.#ensure(serviceName)
    service.seq += 1
    service.requiredAt.set(queryId, service.seq)
  }

  /** The query's last answer turned out to include everything it was asked to check. */
  satisfyQuery(serviceName: string, queryId: string): void {
    this.#ensure(serviceName).requiredAt.delete(queryId)
  }

  /** Record an answer for `queryId` that was requested when the service's count was `seq`. */
  recordAnswer(serviceName: string, queryId: string, seq: number): void {
    const service = this.#ensure(serviceName)
    service.syncedAt.set(queryId, seq)
    const required = service.requiredAt.get(queryId)
    if (required !== undefined && seq >= required) service.requiredAt.delete(queryId)
  }

  /** Whether a server response requested at `seq` is older than what `queryId` already holds. */
  isResponseSuperseded(serviceName: string, queryId: string, seq: number | undefined): boolean {
    if (seq === undefined) return false
    const current = this.#services.get(serviceName)?.syncedAt.get(queryId)
    return current !== undefined && seq < current
  }

  /** Whether a settled query's rows are current as of everything that may have changed them. */
  isQuerySynced(serviceName: string, queryId: string): boolean {
    const service = this.#services.get(serviceName)
    const syncedAt = service?.syncedAt.get(queryId)
    if (!service || syncedAt === undefined) return false
    return syncedAt >= Math.max(service.trustedFrom, service.requiredAt.get(queryId) ?? 0)
  }

  /**
   * The count `ownerId`'s answer was requested at, when that answer is current and was
   * requested after `queryId` was last asked to check its rows.
   */
  answeredSince(serviceName: string, ownerId: string, queryId: string): number | undefined {
    if (!this.isQuerySynced(serviceName, ownerId)) return undefined
    const service = this.#services.get(serviceName)!
    const syncedAt = service.syncedAt.get(ownerId)!
    return syncedAt >= (service.requiredAt.get(queryId) ?? 0) ? syncedAt : undefined
  }

  #ensure(serviceName: string): ServiceSync {
    let service = this.#services.get(serviceName)
    if (!service) {
      service = { seq: 0, trustedFrom: 0, syncedAt: new Map(), requiredAt: new Map() }
      this.#services.set(serviceName, service)
    }
    return service
  }
}
