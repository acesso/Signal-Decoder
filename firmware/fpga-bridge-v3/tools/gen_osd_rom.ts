// The OSD engine's generator (rtl/osd_eng.v), from ft8_lib's (lib/ft8_lib/ft8/constants.c):
//
//   rtl/osd_gen.hex  row k of the (174,91) code's generator is the unit vector k then 83 parity bits;
//                    the parity bits of row k in 3 words of 36 bits (0-35, 36-71, 72-82), one a line,
//                    9 hex digits, word 3k + w: 273 lines (one block RAM)
//
// As esp32-cat-bridge/main/ft8_deep.c's gen_init: parity bit p of row k is bit k of the table's row p
// (byte k / 8, from bit 7 down). Run from firmware/fpga-bridge-v3: npx tsx tools/gen_osd_rom.ts
import { readFileSync, writeFileSync } from 'node:fs';

const src = readFileSync('../../lib/ft8_lib/ft8/constants.c', 'utf8');
const m = src.match(/kFTX_LDPC_generator\[[^\]]*\]\[[^\]]*\]\s*=\s*\{([\s\S]*?)\};/);
if (!m) throw new Error('kFTX_LDPC_generator not found');
const body = m[1].replace(/\/\/[^\n]*/g, '');
const vals = [...body.matchAll(/0x([0-9a-fA-F]+)/g)].map(x => parseInt(x[1], 16));
const M = 83, K = 91, KB = 12;
if (vals.length !== M * KB) throw new Error(`${vals.length} bytes`);

const lines: string[] = [];
const W = (1n << 36n) - 1n;
for (let k = 0; k < K; k++) {
  let par = 0n;
  for (let p = 0; p < M; p++) if (vals[p * KB + (k >> 3)] & (0x80 >> (k % 8))) par |= 1n << BigInt(p);
  for (let w = 0; w < 3; w++) lines.push(((par >> BigInt(36 * w)) & W).toString(16).padStart(9, '0'));
}
writeFileSync('rtl/osd_gen.hex', lines.join('\n') + '\n');
let ones = 0;
for (let p = 0; p < M; p++) if (vals[p * KB] & 0x80) ones++;
console.log(`${lines.length} words; row 0 parity ${ones} ones`);
