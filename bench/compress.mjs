// Compression throughput and size against the reference library (node:zlib,
// level 3), on the fixtures' content or on a directory of raw files (*.raw)
// given as argument. Runs in Node and Bun.
//   node bench/compress.mjs [dir]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { compress } from '../compress.mjs';

const arg = process.argv[2];
let inputs;
if (arg) inputs = fs.readdirSync(arg).filter((f) => f.endsWith('.raw')).map((f) => new Uint8Array(fs.readFileSync(path.join(arg, f))));
else {
  const dir = new URL('../test/compress-fixtures/', import.meta.url).pathname;
  inputs = fs.readdirSync(dir).filter((f) => f.endsWith('.zst')).map((f) => new Uint8Array(zlib.zstdDecompressSync(fs.readFileSync(path.join(dir, f)))));
}
const mb = inputs.reduce((s, x) => s + x.length, 0) / 1e6;
const cpu = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1e3; };
const level3 = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3, [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
const impls = { 'compress.mjs': (x) => compress(x), 'node:zlib 3': (x) => zlib.zstdCompressSync(x, level3) };
const best = {}, size = {};
for (const n in impls) best[n] = Infinity, size[n] = inputs.reduce((s, x) => s + impls[n](x).length, 0);
for (let r = 0; r < 15; r++) for (const [n, f] of Object.entries(impls)) {
  const t = cpu();
  for (const x of inputs) f(x);
  best[n] = Math.min(best[n], cpu() - t);
}
const engine = typeof Bun !== 'undefined' ? `Bun ${Bun.version}` : `Node ${process.version}`;
console.log(`${engine}, ${inputs.length} inputs, ${mb.toFixed(1)} MB`);
for (const n in impls) console.log(`  ${n.padEnd(13)} ${(mb / best[n] * 1e3).toFixed(0).padStart(4)} MB/s   ${(size[n] / 1e6).toFixed(2)} MB (ratio ${(mb * 1e6 / size[n]).toFixed(2)})`);
