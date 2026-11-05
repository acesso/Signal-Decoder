// Who may transmit through the bridge (GET/POST /tx-control, the S3's
// "tx_control" feature): the bridge's own FT8 station, or this app. Never
// both: the bridge drops this app's TX commands and refuses its TX slots
// while it holds control, and refuses its own transmissions while this app
// does. This mirror lets the app say so before trying (useRadioCAT's PTT and
// TUNE refuse with a clear reason) and offers the switch.
import { createRoot, createSignal } from 'solid-js'

export type TxOwner = 'bridge' | 'client'

/** ws(s)://host[...] -> http(s)://host */
function httpBase(bridgeWsUrl: string): string | null {
  try {
    const u = new URL(bridgeWsUrl)
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null
    return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`
  } catch {
    return null
  }
}

export const bridgeTxControl = createRoot(() => {
  const [base, setBase] = createSignal<string | null>(null)
  const [owner, setOwner] = createSignal<TxOwner | null>(null)

  async function refresh() {
    const b = base()
    if (!b) { setOwner(null); return }
    try {
      const r = await fetch(`${b}/tx-control`)
      if (!r.ok) { setOwner(null); return }   // a bridge without TX control
      const j = (await r.json()) as { owner?: unknown }
      setOwner(j.owner === 'bridge' || j.owner === 'client' ? j.owner : null)
    } catch {
      setOwner(null)
    }
  }

  return {
    /** Who holds TX control, or null (no bridge, or one without the feature: no restriction). */
    owner,
    /** True when the bridge holds TX control: this app must not key. */
    blocked: () => owner() === 'bridge',
    attach(bridgeWsUrl: string | undefined) {
      const b = bridgeWsUrl ? httpBase(bridgeWsUrl) : null
      if (b === base()) return
      setBase(b)
      void refresh()
    },
    refresh,
    /** Hands TX control over; resolves to null, or the bridge's reason for refusing. */
    async set(next: TxOwner): Promise<string | null> {
      const b = base()
      if (!b) return 'No bridge.'
      try {
        const r = await fetch(`${b}/tx-control`, { method: 'POST', body: JSON.stringify({ owner: next }) })
        const j = (await r.json().catch(() => ({}))) as { owner?: unknown; error?: unknown }
        if (!r.ok) return typeof j.error === 'string' ? j.error : `The bridge refused (HTTP ${r.status}).`
        setOwner(j.owner === 'bridge' || j.owner === 'client' ? j.owner : next)
        return null
      } catch {
        return 'The bridge did not answer.'
      }
    },
  }
})

/** The reason shown when this app tries to key while the bridge holds TX control. */
export const TX_CONTROL_BLOCKED_REASON =
  "TX control is with the bridge's FT8 station — switch it to this app (the TX chip next to PTT) to transmit from here."
