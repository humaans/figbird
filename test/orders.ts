// Pick any chain's head. Each legal schedule has exactly one such first step.
export function* orders<T extends string>(...chains: T[][]): Generator<T[]> {
  if (chains.every(chain => !chain.length)) yield []
  for (const [i, [head, ...tail]] of chains.entries()) {
    if (head === undefined) continue
    for (const rest of orders(...chains.map((chain, j) => (i === j ? tail : chain)))) {
      yield [head, ...rest]
    }
  }
}
