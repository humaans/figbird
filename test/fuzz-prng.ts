/**
 * Deterministic PRNG (Mulberry32) for permanent seeded model-based fuzz tests.
 * Every seed reproduces the exact same action sequence and failure trace.
 */
import type { ExecutionContext } from 'ava'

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

/** The single seed `FUZZ_SEED=<int>` asks to replay, or undefined for a full run. */
export function requestedFuzzSeed(): number | undefined {
  const raw = process.env.FUZZ_SEED
  if (raw === undefined || raw.trim() === '') return undefined
  const seed = Number(raw)
  if (!Number.isInteger(seed)) {
    throw new Error(`FUZZ_SEED must be an integer, got ${JSON.stringify(raw)}`)
  }
  return seed
}

/**
 * Return `[start..end]`, or `[seed]` if `FUZZ_SEED=<int>` falls inside `[start..end]`.
 * A `FUZZ_SEED` outside the range is logged and the test passes without running a seed,
 * so replaying one test's seed skips the others visibly rather than silently.
 */
export function fuzzSeeds(t: ExecutionContext, start: number, end: number): number[] {
  const seed = requestedFuzzSeed()
  if (seed === undefined) return Array.from({ length: end - start + 1 }, (_, i) => start + i)
  if (seed >= start && seed <= end) return [seed]
  t.log(`FUZZ_SEED=${seed} is outside this test's seeds ${start}..${end}; skipped`)
  t.pass()
  return []
}

/** Annotate any uncaught failure inside a fuzz seed with its seed and action trace. */
export async function withFuzzTrace<T>(trace: readonly string[], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    const summary = trace.join(' -> ')
    if (error instanceof Error && !error.message.includes(summary)) {
      error.message = `${error.message} [fuzz trace: ${summary}]`
    }
    throw error
  }
}
