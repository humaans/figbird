export interface AbandonedRead {
  readonly coldReadGroup?: object
  retainRenderRead?(onExpire: () => void): void
  canEvictAbandonedRead(): boolean
  evictAbandonedRead(): boolean
}

export interface ManagedRef extends AbandonedRead {
  dispose(): void
}

export interface RefLifecycleCallbacks {
  onEvict: () => void
  onIdle: () => void
  onLeaseExpired: () => void
}

/** Parallel Suspense reads retain and evict together so large reads can commit. */
export function trimAbandonedReads<T extends AbandonedRead>(
  cache: ReadonlyMap<string, T>,
  protectedRef: T | undefined,
): void {
  protectedRef?.retainRenderRead?.(() => trimAbandonedReads(cache, undefined))
  if (cache.size <= 20) return
  const groups = new Map<object, T[]>()
  for (const ref of cache.values()) {
    const key = ref.coldReadGroup ?? ref
    const group = groups.get(key) ?? []
    group.push(ref)
    // The most recently accessed member determines the group's recency.
    groups.delete(key)
    groups.set(key, group)
  }
  let retained = groups.size
  for (const group of groups.values()) {
    if (retained <= 20) return
    if (group.some(ref => ref === protectedRef || !ref.canEvictAbandonedRead())) continue
    for (const ref of group) ref.evictAbandonedRead()
    retained--
  }
}

/** Interns active query refs with LRU recency and bounded abandoned-read eviction. */
export class RefRegistry<TRef extends ManagedRef> {
  readonly #refs = new Map<string, TRef>()

  get(key: string): TRef | undefined {
    return this.#refs.get(key)
  }

  isCurrent(key: string, ref: TRef): boolean {
    return this.#refs.get(key) === ref
  }

  values(): IterableIterator<TRef> {
    return this.#refs.values()
  }

  getOrCreate(key: string, create: (callbacks: RefLifecycleCallbacks) => TRef): TRef {
    let ref = this.#refs.get(key)
    if (ref) {
      // Map insertion order is LRU order so active Suspense retries stay protected.
      this.#refs.delete(key)
      this.#refs.set(key, ref)
    } else {
      ref = create({
        // Evict only if the registry still points at THIS ref. An already-replaced ref
        // cleaning up (e.g. StrictMode's unsubscribe/resubscribe cycle) must not delete
        // its successor's entry: every render would then intern a fresh ref whose
        // subscription tears down the previous one, an unsubscribe/re-intern loop.
        onEvict: () => {
          if (this.#refs.get(key) === ref) this.#refs.delete(key)
        },
        onIdle: () => this.trim(ref && this.isCurrent(key, ref) ? ref : undefined),
        onLeaseExpired: () => this.trim(undefined),
      })
      this.#refs.set(key, ref)
    }
    this.trim(ref)
    return ref
  }

  deleteIfCurrent(key: string, ref: TRef): boolean {
    if (this.#refs.get(key) !== ref) return false
    this.#refs.delete(key)
    return true
  }

  trim(protectedRef: TRef | undefined): void {
    trimAbandonedReads(this.#refs, protectedRef)
  }

  disposeAll(): void {
    for (const ref of this.#refs.values()) ref.dispose()
    this.#refs.clear()
  }
}
