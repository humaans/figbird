import { systemClock, type Clock, type ClockTimer } from './clock.js'
/** One timer bounds idle query retention without one timeout per cache entry. */
export class QueryRetention {
  readonly #clock: Clock
  readonly #duration: number
  readonly #expire: (queryId: string) => void
  /** In deadline order, because every entry waits equally long. */
  readonly #deadlines = new Map<string, number>()
  #timer: ClockTimer | null = null
  #disposed = false

  /** `expire` releases an idle entry. */
  constructor(duration: number, expire: (queryId: string) => void, clock: Clock = systemClock) {
    if (
      duration !== Infinity &&
      (!Number.isFinite(duration) || duration < 0 || duration > 2_147_483_647)
    ) {
      throw new RangeError('Figbird(): gcTime must be between 0 and 2147483647, or Infinity')
    }
    this.#clock = clock
    this.#duration = duration
    this.#expire = expire
  }

  retain(queryId: string): void {
    if (this.#disposed || this.#duration === Infinity) return
    this.#deadlines.delete(queryId)
    this.#deadlines.set(queryId, this.#clock.now() + this.#duration)
    this.#arm()
  }

  cancel(queryId: string): void {
    this.#deadlines.delete(queryId)
  }

  dispose(): void {
    this.#disposed = true
    this.#timer?.cancel()
    this.#timer = null
    this.#deadlines.clear()
  }

  #arm(): void {
    if (this.#disposed || this.#timer !== null) return
    const [next] = this.#deadlines.values()
    if (next === undefined) return
    this.#timer = this.#clock.setTimeout(
      () => {
        this.#timer = null
        const now = this.#clock.now()
        // Sweep a copy: a callback may retain its entry again, for the next timer.
        for (const [queryId, deadline] of [...this.#deadlines]) {
          if (deadline > now) break
          if (this.#deadlines.get(queryId) !== deadline) continue
          this.#deadlines.delete(queryId)
          this.#expire(queryId)
        }
        this.#arm()
      },
      Math.max(0, next - this.#clock.now()),
    )
    this.#timer.unref()
  }
}
