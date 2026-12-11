// Reads the FPGA's I/Q sessions off its microSD card (raw sectors written by
// firmware/fpga-bridge-v3/rtl/sd_rec.v, started with POST /fpga-rec) and
// writes each as the same WAV + JSON pair scripts/iq-record.ts makes:
// 2 channels (I, Q), signed 24-bit, plus the UTC of the first sample.
//
// The source is the card itself (needs read access: sudo, or a dd copy) or
// an image of part of it; --first-lba says which card sector the source's
// first byte is (0 for the whole card; 2048 for `dd ... bs=1M skip=1`).
//
// Usage:
//   npx tsx scripts/sd-iq-extract.ts <card or image> [--first-lba N] --list
//   npx tsx scripts/sd-iq-extract.ts <card or image> [--first-lba N] --session N
//       [--out <file.wav>] [--dial <Hz>]
// Sessions start at LBA 2048, each on a 1 MB boundary after the previous.
// Gaps (frames the FPGA dropped) are filled with zeros and counted.
import { closeSync, openSync, readSync, writeFileSync, writeSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const VALUED = new Set(['--first-lba', '--session', '--out', '--dial']);
const SRC = args.find((a, i) => !a.startsWith('--') && !(i > 0 && VALUED.has(args[i - 1])));
const FIRST_LBA = Number(opt('first-lba') ?? 0);
const FIRST_SESSION_LBA = 2048;
const FPS = 82;

if (!SRC) { console.error('usage: sd-iq-extract.ts <card or image> [--first-lba N] (--list | --session N [--out f.wav] [--dial Hz])'); process.exit(1); }
const fd = openSync(SRC, 'r');

function readSectors(lba: number, n: number): Buffer | null {
  const buf = Buffer.alloc(512 * n);
  const pos = (lba - FIRST_LBA) * 512;
  if (pos < 0) return null;
  const got = readSync(fd, buf, 0, buf.length, pos);
  return got === buf.length ? buf : got >= 512 ? buf.subarray(0, got - (got % 512)) : null;
}

type Session = { id: number; lba: number; utcUs: bigint; fs: number; dataSectors: number };

function sessionAt(lba: number): Session | null {
  const s = readSectors(lba, 1);
  if (!s || s.toString('latin1', 0, 4) !== 'IQSS') return null;
  if (s[20] !== FPS || s[21] !== 3 || s[22] !== 2) throw new Error(`session at LBA ${lba}: unknown format`);
  return { id: s.readUInt32LE(4), lba, utcUs: s.readBigInt64LE(8), fs: s.readUInt32LE(16), dataSectors: 0 };
}

// Counts the data sectors of a session (its "IQRS" sectors with its id).
function countData(sess: Session): number {
  let n = 0;
  const CHUNK = 2048;
  for (;;) {
    const b = readSectors(sess.lba + 1 + n, CHUNK);
    if (!b) return n;
    for (let k = 0; k < b.length / 512; k++) {
      const o = k * 512;
      if (b.toString('latin1', o, o + 4) !== 'IQRS' || b.readUInt32LE(o + 4) !== sess.id) return n + k;
    }
    n += b.length / 512;
  }
}

function listSessions(): Session[] {
  const out: Session[] = [];
  let lba = FIRST_SESSION_LBA;
  for (;;) {
    const s = sessionAt(lba);
    if (!s) return out;
    s.dataSectors = countData(s);
    out.push(s);
    lba = Math.ceil((lba + 1 + s.dataSectors) / 2048) * 2048;
  }
}

function extract(sess: Session, outPath: string, dialHz: number | null) {
  const out = openSync(outPath, 'w');
  writeSync(out, Buffer.alloc(44));
  let written = 0, gapFrames = 0, gaps = 0, lastDropped = 0;
  const CHUNK = 2048;
  for (let done = 0; done < sess.dataSectors; done += CHUNK) {
    const b = readSectors(sess.lba + 1 + done, Math.min(CHUNK, sess.dataSectors - done))!;
    for (let k = 0; k < b.length / 512; k++) {
      const o = k * 512;
      const first = b.readUInt32LE(o + 8);
      lastDropped = b.readUInt32LE(o + 12);
      const n = b.readUInt16LE(o + 508);
      if (first > written) {
        const g = first - written;
        writeSync(out, Buffer.alloc(g * 6));
        written += g; gapFrames += g; gaps++;
      } else if (first < written) throw new Error(`sector ${sess.lba + 1 + done + k}: frame ${first} goes back (have ${written})`);
      writeSync(out, b, o + 16, n * 6);
      written += n;
    }
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + written * 6, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(sess.fs, 24); h.writeUInt32LE(sess.fs * 6, 28); h.writeUInt16LE(6, 32); h.writeUInt16LE(24, 34);
  h.write('data', 36); h.writeUInt32LE(written * 6, 40);
  writeSync(out, h, 0, 44, 0);
  closeSync(out);
  const startUs = Number(sess.utcUs);
  const meta = {
    format: 'I/Q, 2 channels (left I, right Q), signed 24-bit PCM, raw from the converter',
    sent_as: 'FPGA microSD session (sd_rec), 24-bit',
    source_card: SRC,
    session: sess.id,
    lba: sess.lba,
    fs: sess.fs,
    frames: written,
    seconds: written / sess.fs,
    start_utc: new Date(startUs / 1000).toISOString(),
    start_utc_us: startUs,
    clock_synced: true,
    dial_hz: dialHz,
    q_recorded: true,
    missed_messages: 0,
    zero_filled_frames: gapFrames,
    gaps,
    fpga_dropped_frames: lastDropped,
  };
  writeFileSync(outPath.replace(/\.wav$/i, '') + '.json', JSON.stringify(meta, null, 2) + '\n');
  console.log(`${outPath}: session ${sess.id}, ${meta.seconds.toFixed(1)} s at ${sess.fs} Hz from ${meta.start_utc}, ` +
    `${gaps} gaps (${gapFrames} frames)`);
}

const sessions = listSessions();
if (args.includes('--list') || !opt('session')) {
  if (!sessions.length) console.log(`no sessions found at LBA ${FIRST_SESSION_LBA}`);
  for (const s of sessions) {
    console.log(`session ${s.id}: LBA ${s.lba}, ${new Date(Number(s.utcUs) / 1000).toISOString()}, ` +
      `${s.fs} Hz, ${s.dataSectors} data sectors (~${(s.dataSectors * FPS / s.fs).toFixed(1)} s)`);
  }
} else {
  const want = Number(opt('session'));
  const s = sessions.find((x) => x.id === want);
  if (!s) { console.error(`no session ${want} on ${SRC}`); process.exit(1); }
  const outPath = opt('out') ?? `sd-session-${want}.wav`;
  extract(s, outPath, opt('dial') ? Number(opt('dial')) : null);
}
closeSync(fd);
