// A message's words, each callsign in its colour (a click selects its contact), my call marked,
// reports in their SNR colour: the decode table's and the contact cards' message text.
import { For } from 'solid-js'
import type { Contact } from '$decoder-lib/ft/parser'
import { isCallWord } from '$decoder-lib/models/gridMemory'
import { contactColor } from '$decoder-lib/models/callGrids'

export function snrColor(db: number): string {
  return db >= -5 ? '#16a34a' : db >= -15 ? '#eab308' : '#a3adbf'
}
const RPT_TOKEN = /^R?[+-][0-9]{1,2}$/

export default function MsgText(props: { msg: string; myCall: string; getContact: (cs: string) => Contact | undefined; onSelect: (cs: string) => void }) {
  return (
    <For each={props.msg.trim().split(/\s+/)}>
      {(w, i) => {
        const sep = i() > 0 ? ' ' : ''
        const isMe = props.myCall && w.toUpperCase() === props.myCall.toUpperCase()
        if (isMe) {
          return (
            <>
              {sep}
              <span class="rounded px-0.5 font-bold" style={{ color: '#f0e68c', background: 'rgba(240,230,140,0.12)' }}>
                {w}
              </span>
            </>
          )
        }
        const c = props.getContact(w)
        if (c) {
          return (
            <>
              {sep}
              <button onClick={() => props.onSelect(w)} class="font-bold hover:underline" style={{ color: c.color }} title={`Show ${w} in Contacts`}>
                {w}
              </button>
            </>
          )
        }
        // a call that is no contact (hashed <...> calls stay plain): its atlas colour, as on the bridge
        const bare = w.replace(/^<|>$/g, '')
        if (!w.startsWith('<...') && isCallWord(bare)) {
          return (
            <>
              {sep}
              <span class="font-bold" style={{ color: contactColor(bare) }}>{w}</span>
            </>
          )
        }
        if (RPT_TOKEN.test(w)) {
          return (
            <>
              {sep}
              <span style={{ color: snrColor(parseInt(w.replace(/^R/, ''), 10)) }}>{w}</span>
            </>
          )
        }
        return (
          <>
            {sep}
            {w}
          </>
        )
      }}
    </For>
  )
}
