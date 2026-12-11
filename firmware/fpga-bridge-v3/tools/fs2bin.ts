// Gowin .fs (ASCII bits, // comments) to the raw image the configuration flash holds (MSB first),
// for POST /fpga-ota on the S3.
//
//     npx tsx tools/fs2bin.ts out/bridge/impl/pnr/bridge.fs out/bridge.bin
import { readFileSync, writeFileSync } from 'node:fs';

const [inPath, outPath] = process.argv.slice(2);
if (!inPath || !outPath || process.argv.length !== 4) {
  console.log('usage: tools/fs2bin.ts in.fs out.bin');
  process.exit(2);
}
const bits: string[] = [];
for (const raw of readFileSync(inPath, 'ascii').split('\n')) {
  const line = raw.trim();
  if (!line || line.startsWith('//')) continue;
  if (!/^[01]+$/.test(line)) { console.error(`not a bit line: ${JSON.stringify(line.slice(0, 40))}`); process.exit(1); }
  bits.push(line);
}
const s = bits.join('');
if (s.length % 8) { console.error(`${s.length} bits: not whole bytes`); process.exit(1); }
const data = Buffer.alloc(s.length / 8);
for (let i = 0; i < data.length; i++) data[i] = parseInt(s.substr(i * 8, 8), 2);
writeFileSync(outPath, data);
console.log(`${outPath}: ${data.length} bytes`);
