/** A query ref the registry interns and holds for renders that have not committed yet. */
export interface ManagedRef {
  holdForRender(): void
  dispose(): void
}

/** Interns query refs. A ref removes itself once nothing holds it. */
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

  getOrCreate(key: string, create: (onEvict: () => void) => TRef): TRef {
    let ref = this.#refs.get(key)
    if (!ref) {
      // Evict only if the registry still points at THIS ref. An already-replaced ref
      // cleaning up (e.g. StrictMode's unsubscribe/resubscribe cycle) must not delete
      // its successor's entry: every render would then intern a fresh ref whose
      // subscription tears down the previous one, an unsubscribe/re-intern loop.
      ref = create(() => {
        if (ref) this.deleteIfCurrent(key, ref)
      })
      this.#refs.set(key, ref)
    }
    ref.holdForRender()
    return ref
  }

  deleteIfCurrent(key: string, ref: TRef): boolean {
    if (this.#refs.get(key) !== ref) return false
    this.#refs.delete(key)
    return true
  }

  disposeAll(): void {
    for (const ref of this.#refs.values()) ref.dispose()
    this.#refs.clear()
  }
}
