import { useLayoutEffect } from 'react'
import { useState } from 'react'
import { useFind } from '../lib'
import { dom, it } from './dom.js'
import { mockFeathers } from './helpers'
import { createSchema, service, FeathersAdapter, Figbird, FigbirdProvider } from '../lib'

interface Thing {
  id: number
  fk: string
  updatedAt?: number
}

const schema = createSchema({
  services: {
    things: service<{ item: Thing }>(),
  },
})

// Regression: calling refetch() and changing the hook's query params in the
// same tick must still issue a fetch for the new params (worked in 0.20).
it('useFind refetches when params change right after refetch()', async t => {
  const { render, flush, unmount, $, act } = dom()

  const feathers = mockFeathers({
    things: { data: {} },
  })

  const findCalls: Array<Record<string, unknown> | undefined> = []
  feathers.service('things').find = (params?: { query?: Record<string, unknown> }) => {
    findCalls.push(params?.query)
    const fk = params?.query?.fk
    const rows = Object.values(feathers.service('things').data).filter(
      item => item !== undefined && (item as unknown as Thing).fk === fk,
    )
    return Promise.resolve({ total: rows.length, limit: 100, skip: 0, data: rows })
  }

  const adapter = new FeathersAdapter(feathers)
  const figbird = new Figbird({
    schema,
    adapter,
    eventBatchInterval: 0,
    reconcileCooldown: 0,
  })

  let refetch: () => void
  let setFk: (fk: string) => void

  function Things() {
    const [fk, _setFk] = useState('A')
    useLayoutEffect(() => {
      setFk = _setFk
    }, [_setFk])
    const things = useFind('things', { query: { fk }, allPages: true, skip: !fk })
    useLayoutEffect(() => {
      refetch = things.refetch
    })
    return (
      <div className='data'>
        {things.status === 'success' ? JSON.stringify(things.data.map(x => x.id)) : things.status}
      </div>
    )
  }

  render(
    <FigbirdProvider figbird={figbird}>
      <Things />
    </FigbirdProvider>,
  )

  await flush()
  t.is($('.data')!.innerHTML, '[]', 'settled empty for fk A')

  // The server now has a row for fk B (created out-of-band, no realtime event)
  feathers.service('things').data = { 1: { id: 1, fk: 'B' } }

  // Same handler: refetch() for the still-current params, then change params
  await flush(() => {
    act(() => {
      refetch()
      setFk('B')
    })
  })

  t.true(
    findCalls.some(q => q?.fk === 'B'),
    `expected a find for fk B, saw: ${JSON.stringify(findCalls)}`,
  )
  t.is($('.data')!.innerHTML, '[1]', 'shows the row for fk B')

  unmount()
})
