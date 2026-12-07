/**
 * Deterministic PRNG (Mulberry32) for permanent seeded model-based fuzz tests.
 * Every seed reproduces the exact same action sequence and failure trace.
 */
export interface SeededRng {
  readonly seed: number
  /** Uniform float in [0, 1). */
  next(): number
  /** Uniform integer in [0, max). */
  int(max: number): number
  /** True with probability `probability` (default 0.5). */
  bool(probability?: number): boolean
  /** Pick one element from a non-empty readonly array. */
  pick<T>(items: readonly T[]): T
}

export function createRng(seed: number): SeededRng {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    seed,
    next,
    int: max => Math.floor(next() * max),
    bool: (probability = 0.5) => next() < probability,
    pick: items => items[Math.floor(next() * items.length)]!,
  }
}
