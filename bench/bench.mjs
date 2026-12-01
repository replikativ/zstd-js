// Throughput against the reference library (node:zlib), on the fixtures or a
// directory of .zst files given as argument. Runs in Node and Bun.
//   node bench/bench.mjs [dir]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { decompress, xxh64Backend } from '../zstd.mjs';

const dir = process.argv[2] || new URL('../test/fixtures/', import.meta.url).pathname;
const frames = fs.readdirSync(dir).filter((f) => f.endsWith('.zst')).map((f) => new Uint8Array(fs.readFileSync(path.join(dir, f))));
const mb = frames.reduce((s, f) => s + zlib.zstdDecompressSync(f).length, 0) / 1e6;
const cpu = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1e3; };
const impls = { 'zstd.mjs': (f) => decompress(f), 'node:zlib': (f) => zlib.zstdDecompressSync(f) };
const best = {};
for (const n in impls) best[n] = Infinity;
for (let r = 0; r < 30; r++) for (const [n, f] of Object.entries(impls)) {
  const t = cpu();
  for (const x of frames) f(x);
  best[n] = Math.min(best[n], cpu() - t);
}
const engine = typeof Bun !== 'undefined' ? `Bun ${Bun.version}` : `Node ${process.version}`;
console.log(`${engine}, ${frames.length} frames, ${mb.toFixed(1)} MB, xxh64 ${xxh64Backend()}`);
for (const n in impls) console.log(`  ${n.padEnd(10)} ${(mb / best[n] * 1e3).toFixed(0)} MB/s`);
