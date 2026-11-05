import { bridgeTxControl } from '../bridgeTxControl'

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('bridgeTxControl', () => {
  const realFetch = global.fetch
  let owner = 'bridge'
  let refuse: string | null = null
  beforeEach(() => {
    owner = 'bridge'
    refuse = null
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith('http://s3/')) return { ok: false, json: async () => ({}) }   // no /tx-control
      if (init?.method === 'POST') {
        if (refuse) return { ok: false, status: 409, json: async () => ({ error: refuse }) }
        owner = JSON.parse(String(init.body)).owner
      }
      return { ok: true, json: async () => ({ owner, keyed: false }) }
    }) as unknown as typeof fetch
  })
  afterAll(() => { global.fetch = realFetch })

  it('blocks this app while the bridge holds TX control, not otherwise', async () => {
    bridgeTxControl.attach('ws://s3/cat')
    await flush()
    expect(bridgeTxControl.owner()).toBe('bridge')
    expect(bridgeTxControl.blocked()).toBe(true)

    expect(await bridgeTxControl.set('client')).toBeNull()
    expect(bridgeTxControl.blocked()).toBe(false)

    bridgeTxControl.attach('ws://a1s/cat')   // a bridge without the feature: no restriction
    await flush()
    expect(bridgeTxControl.owner()).toBeNull()
    expect(bridgeTxControl.blocked()).toBe(false)
  })

  it("passes on the bridge's reason for refusing", async () => {
    bridgeTxControl.attach('ws://s3/cat')
    await flush()
    refuse = "the bridge's automatic QSOs are on: stop them first"
    expect(await bridgeTxControl.set('client')).toBe(refuse)
    expect(bridgeTxControl.owner()).toBe('bridge')
  })
})
