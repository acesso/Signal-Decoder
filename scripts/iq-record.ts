// Records the S3 bridge's raw I/Q (ws://<bridge>/iq-raw, iq_dsp.h) to a WAV
// file for bridge v3 phase A (doc/plans/bridge-v3/PLAN.md): 2 channels,
// left = I, right = Q, signed 24-bit at the converter's rate, exactly as the
// converter gave them (no DC removal, no I/Q correction). A JSON file next to
// the WAV keeps what the samples alone do not say: the UTC of the first
// sample, the bridge's I/Q correction and the dial frequency, and the gaps.
//
// The bridge sends 16-bit samples with a shift per channel and message
// (block floating point, 384 KB/s at 96 kHz, what a phone hotspot carries);
// --bits 24 asks for the 24-bit samples (576 KB/s). The WAV is 24-bit either way.
// --i-only asks for I alone (192 KB/s in 16 bits); the WAV's Q channel is then
// zero and the JSON says so.
//
// Messages the PC missed (Wi-Fi stalls) are filled with zeros so the timing
// stays right; they are counted in the JSON, as are frames the bridge itself
// lost before its DSP (input overruns).
//
// Usage:
//   npx tsx scripts/iq-record.ts --host <bridge> --seconds 60 --out <file.wav>
//       [--align 15] [--dial <Hz>] [--bits 24] [--i-only]
//   --align N   start on the next UTC second that is a multiple of N (15 for
//               FT8 windows); needs the bridge's clock synced (NTP).
//   --dial Hz   the radio's dial frequency, kept in the JSON.
import { closeSync, openSync, writeSync, writeFileSync } from 'node:fs';

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

const HOST = arg('host', 'usdx-bridge-s3.local')!;
const SECONDS = Number(arg('seconds', '60'));
const ALIGN = Number(arg('align', '0'));
const OUT = arg('out', `iq-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`)!;
const DIAL = arg('dial');
const BITS24 = arg('bits') === '24';
const I_ONLY = process.argv.includes('--i-only');

const HDR = 32;
const RAW_FLAG_CLOCK_SYNCED = 1;
const RAW_FLAG_I_ONLY = 2;

function wavHeader(fs: number, dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);        // PCM
  h.writeUInt16LE(2, 22);        // I, Q
  h.writeUInt32LE(fs, 24);
  h.writeUInt32LE(fs * 6, 28);
  h.writeUInt16LE(6, 32);
  h.writeUInt16LE(24, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

async function getJson(path: string): Promise<any> {
  try {
    const r = await fetch(`http://${HOST}${path}`, { signal: AbortSignal.timeout(3000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function main() {
  const iqConfig = await getJson('/iq-config');
  if (!iqConfig) throw new Error(`no answer from http://${HOST}/iq-config`);
  const dialHz: number | null = DIAL ? Number(DIAL) : null;

  const fd = openSync(OUT, 'w');
  writeSync(fd, wavHeader(0, 0));

  let fs = 0;
  let wanted = 0;            // frames to record, once fs is known
  let written = 0;           // frames in the file
  let startUtcUs: number | null = null;
  let synced = false;
  let nextSeq = -1;
  let gapMessages = 0, gapFrames = 0;
  let inDropped0 = -1, inDropped = 0;
  let messages = 0, bytesIn = 0;
  const t0 = Date.now();

  const ws = new WebSocket(`ws://${HOST}/iq-raw?bits=${BITS24 ? 24 : 16}${I_ONLY ? '&iq=i' : ''}`);
  ws.binaryType = 'arraybuffer';

  let failure: Error | null = null;
  let lastMessage = Date.now();
  await new Promise<void>((resolve) => {
    const progress = setInterval(() => {
      const s = (Date.now() - t0) / 1000;
      const left = wanted ? Math.max(0, (wanted - written) / fs) : NaN;
      process.stdout.write(`\r${s.toFixed(0)} s  ${(bytesIn / 1024 / s).toFixed(0)} KB/s  ` +
        `recorded ${(written / (fs || 1)).toFixed(1)} s  left ${left.toFixed(1)} s  ` +
        `missed ${gapMessages} msg  input lost ${inDropped0 >= 0 ? inDropped - inDropped0 : 0} frames   `);
      if (Date.now() - lastMessage > 5000) finish(new Error('no data for 5 s: stopped, keeping what was recorded'));
    }, 1000);
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearInterval(progress);
      try { ws.close(); } catch { /* closing anyway */ }
      if (err && !failure) failure = err;
      resolve();
    };

    ws.onerror = () => finish(new Error(`WebSocket error on ws://${HOST}/iq-raw (another client already on it?)`));
    ws.onclose = () => { if (!wanted || written < wanted) finish(new Error('the bridge closed the stream')); };
    ws.onmessage = (ev) => {
      if (done) return;
      lastMessage = Date.now();
      const buf = Buffer.from(ev.data as ArrayBuffer);
      if (buf.length < HDR || buf.toString('latin1', 0, 4) !== 'IQR1') return;
      messages++;
      bytesIn += buf.length;
      const seq = buf.readUInt32LE(4);
      const msgFs = buf.readUInt32LE(8);
      const dropped = buf.readUInt32LE(12);
      const utcUs = Number(buf.readBigInt64LE(16));
      const frames = buf.readUInt16LE(24);
      const bps = buf.readUInt8(26);
      const flags = buf.readUInt8(27);
      if (bps !== 2 && bps !== 3) return finish(new Error(`unexpected ${bps} bytes per sample`));
      if (fs && msgFs !== fs) return finish(new Error(`the rate changed from ${fs} to ${msgFs} Hz`));
      const chans = flags & RAW_FLAG_I_ONLY ? 1 : 2;
      let data = buf.subarray(HDR, HDR + frames * chans * bps);
      if (bps === 2 || chans === 1) {
        // to 24-bit I, Q pairs: 16 bits << shift, and Q = 0 when only I came
        const shift = [buf.readUInt8(28), buf.readUInt8(29)];
        const out = Buffer.alloc(frames * 6);
        for (let n = 0; n < chans * frames; n++) {
          const v = bps === 2 ? data.readInt16LE(2 * n) * (1 << shift[n % chans]) : data.readIntLE(3 * n, 3);
          out.writeIntLE(v, chans === 2 ? 3 * n : 6 * n, 3);
        }
        data = out;
      }
      inDropped = dropped;

      if (startUtcUs === null) {
        // Waiting for the start: now, or the first frame on an --align boundary.
        let skip = 0;
        if (ALIGN > 0) {
          if (!(flags & RAW_FLAG_CLOCK_SYNCED)) return finish(new Error('--align needs the bridge clock synced (NTP)'));
          const period = ALIGN * 1e6;
          const boundary = Math.ceil(utcUs / period) * period;
          skip = Math.round((boundary - utcUs) * msgFs / 1e6);
          if (skip >= frames) { nextSeq = seq + 1; return; }
        }
        fs = msgFs;
        wanted = Math.round(SECONDS * fs);
        startUtcUs = utcUs + Math.round(skip * 1e6 / fs);
        synced = !!(flags & RAW_FLAG_CLOCK_SYNCED);
        inDropped0 = dropped;
        data = data.subarray(skip * 6);
      } else if (seq !== nextSeq) {
        const missed = (seq - nextSeq) >>> 0;
        gapMessages += missed;
        const fill = Math.min(missed * frames, wanted - written);
        gapFrames += fill;
        writeSync(fd, Buffer.alloc(fill * 6));
        written += fill;
      }
      nextSeq = (seq + 1) >>> 0;

      const take = Math.min(data.length / 6, wanted - written);
      if (take > 0) writeSync(fd, data, 0, take * 6);
      written += take;
      if (written >= wanted) finish();
    };
  });

  writeSync(fd, wavHeader(fs, written * 6), 0, 44, 0);
  closeSync(fd);
  const meta = {
    format: 'I/Q, 2 channels (left I, right Q), signed 24-bit PCM, raw from the converter',
    sent_as: (BITS24 ? '24-bit' : '16-bit with a shift per channel and 50 ms') + (I_ONLY ? ', I only: Q is zero' : ''),
    q_recorded: !I_ONLY,
    bridge: HOST,
    fs,
    frames: written,
    seconds: written / fs,
    start_utc: startUtcUs !== null ? new Date(startUtcUs / 1000).toISOString() : null,
    start_utc_us: startUtcUs,
    clock_synced: synced,
    source: iqConfig.source,
    iq_correction: iqConfig.iq_correction,   // apply on the PC: swap / negateI / negateQ
    dial_hz: dialHz,
    missed_messages: gapMessages,
    zero_filled_frames: gapFrames,
    input_lost_frames: inDropped0 >= 0 ? inDropped - inDropped0 : 0,
    ...(failure ? { stopped_early: (failure as Error).message } : {}),
  };
  writeFileSync(OUT.replace(/\.wav$/i, '') + '.json', JSON.stringify(meta, null, 2) + '\n');
  console.log(`\n${OUT}: ${meta.seconds.toFixed(1)} s at ${fs} Hz from ${meta.start_utc}` +
    `${synced ? '' : ' (clock not synced)'}; missed ${gapMessages} messages, input lost ${meta.input_lost_frames} frames`);
  if (failure) throw failure;
}

main().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
