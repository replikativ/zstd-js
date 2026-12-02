// Compressor suite. Exits non-zero on any failure.
//
//   node test/compress.mjs              full suite
//   node --jitless test/compress.mjs    the same without the JIT
//
// 1. Byte identity: every frame zstd-java wrote (test/compress-fixtures,
//    test/fixtures) is reproduced exactly from its decompressed content;
//    the review cases (a stale Huffman table, a writer reaching its limit,
//    the 3-byte sequence count) also round-trip.
// 2. Round trips through the reference decoder (node:zlib) and ours, over
//    seeded inputs of many shapes and sizes.
// 3. The FSE count normalization, which replaces Java's 64-bit arithmetic,
//    against a BigInt transcription of the Java code.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { compress, maxCompressedLength, _normalizeCounts } from '../compress.mjs';
import { decompress } from '../zstd.mjs';

let failures = 0;
const fail = (what, detail) => { failures++; if (failures < 20) console.log('FAIL', what, detail ?? ''); };
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)) === 0;

// 1. byte identity with zstd-java
let identical = 0, fixtures = 0;
for (const sub of ['./compress-fixtures/', './fixtures/']) {
  const dir = new URL(sub, import.meta.url);
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.zst')).sort()) {
    const frame = new Uint8Array(fs.readFileSync(new URL(f, dir)));
    const raw = new Uint8Array(zlib.zstdDecompressSync(frame));
    fixtures++;
    try {
      const c = compress(raw);
      if (same(c, frame)) identical++;
      else {
        let i = 0;
        while (i < c.length && c[i] === frame[i]) i++;
        fail(`${sub}${f}`, `differs from zstd-java at byte ${i} (${c.length} vs ${frame.length} bytes)`);
      }
    } catch (e) { fail(`${sub}${f}`, e.stack); }
  }
}

// 2. round trips
let s = 4242;
const rand = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const rnd = (n) => Math.floor(rand() * n);
function input(n, shape) {
  const b = new Uint8Array(n);
  if (shape === 0) for (let i = 0; i < n; i++) b[i] = rnd(256);                        // random
  else if (shape === 1) for (let i = 0; i < n; i++) b[i] = 97 + Math.min(25, Math.floor(-Math.log(rand() + 1e-9) * 3)); // skewed letters
  else if (shape === 2) { const v = Array.from({ length: 1 + rnd(300) }, () => Array.from({ length: 3 + rnd(9) }, () => rnd(256)));
    for (let i = 0; i < n;) for (const x of v[rnd(v.length)]) if (i < n) b[i++] = x; }    // tokens
  else if (shape === 3) { for (let i = 0; i < n;) { const run = 1 + rnd(200), x = rnd(4); for (let k = 0; k < run && i < n; k++) b[i++] = x; } } // runs
  else { for (let i = 0; i < n;) { const k = rnd(3), len = 1 + rnd(5000);                  // mixture
    for (let j = 0; j < len && i < n; j++, i++) b[i] = k === 0 ? rnd(256) : k === 1 ? 0 : (i > 1000 ? b[i - 1000 + rnd(3)] : rnd(16)); } }
  return b;
}
let trips = 0;
const sizes = [];
for (let n = 0; n <= 80; n++) sizes.push(n);
for (let k = 0; k < 120; k++) sizes.push(rnd(5000), rnd(70000), rnd(300000));
sizes.push(131071, 131072, 131073, 262144, 1 << 20);
for (const n of sizes) {
  const raw = input(n, trips % 5);
  trips++;
  try {
    const c = compress(raw);
    if (c.length > maxCompressedLength(n) + 18) fail(`round trip ${n}`, `${c.length} bytes exceeds the bound`);
    if (!same(new Uint8Array(zlib.zstdDecompressSync(c)), raw)) fail(`round trip ${n} (shape ${(trips - 1) % 5})`, 'reference decoder differs');
    if (!same(decompress(c), raw)) fail(`round trip ${n}`, 'our decoder differs');
  } catch (e) { fail(`round trip ${n}`, e.stack); }
}
// views with an offset and fixture content
for (const n of [0, 1, 100, 70000]) {
  const big = input(n + 13, 2), view = big.subarray(13);
  if (!same(decompress(compress(view)), view)) fail(`view at offset 13, ${n} bytes`);
}

// zstd's golden compression inputs (test/golden, BSD): inputs that once broke
// compressors must round-trip
for (const f of fs.readdirSync(new URL('./golden/compression/', import.meta.url))) {
  const raw = new Uint8Array(fs.readFileSync(new URL(`./golden/compression/${f}`, import.meta.url)));
  try {
    const c = compress(raw);
    if (!same(new Uint8Array(zlib.zstdDecompressSync(c)), raw)) fail(`golden ${f}`, 'reference decoder differs');
    if (!same(decompress(c), raw)) fail(`golden ${f}`, 'our decoder differs');
  } catch (e) { fail(`golden ${f}`, e.stack); }
}

// review cases: each decodes, through the reference and ours; the identity
// with zstd-java is checked above with the other fixtures
for (const name of ['stale', 'seq3', 'overrun-373']) {
  const raw = new Uint8Array(zlib.zstdDecompressSync(fs.readFileSync(new URL(`./compress-fixtures/${name}.zst`, import.meta.url))));
  const c = compress(raw);
  try {
    if (!same(new Uint8Array(zlib.zstdDecompressSync(c)), raw)) fail(`${name}: reference decoder differs`);
  } catch (e) { fail(`${name}: reference decoder rejects the frame`, e.message); }
  try {
    if (!same(decompress(c), raw)) fail(`${name}: our decoder differs`);
  } catch (e) { fail(`${name}: our decoder rejects the frame`, e.message); }
}
// a stream that reaches zstd-java's writer limit falls back to raw literals:
// first call of a fresh instance, so the staging buffer is sized for it alone
{
  const fresh = await import('../compress.mjs?fresh');
  const raw = new Uint8Array(fs.readFileSync(new URL('./compress-inputs/overrun-373.raw', import.meta.url)));
  const want = new Uint8Array(fs.readFileSync(new URL('./compress-fixtures/overrun-373.zst', import.meta.url)));
  try { if (!same(fresh.compress(raw), want)) fail('overrun-373 in a fresh instance differs from zstd-java'); }
  catch (e) { fail('overrun-373 in a fresh instance', `${e.constructor.name}: ${e.message}`); }
}
// any ArrayBufferView compresses its bytes; anything else is a TypeError
{
  const bytes = input(10000, 2), expect = compress(bytes);
  const views = [new Uint16Array(bytes.buffer, 0, 5000), new Float64Array(bytes.buffer, 0, 1250),
    new DataView(bytes.buffer), Buffer.from(bytes)];
  for (const v of views) if (!same(compress(v), expect)) fail(`compress(${v.constructor.name}) is not compress of its bytes`);
  for (const bad of ['text', [1, 2, 3], bytes.buffer, null]) {
    try { compress(bad); fail(`compress(${Object.prototype.toString.call(bad)}) did not throw`); }
    catch (e) { if (!(e instanceof TypeError)) fail(`compress(${Object.prototype.toString.call(bad)})`, `${e.constructor.name} instead of TypeError`); }
  }
  for (const n of [2 ** 31 - 1, 2 ** 32 + 5]) if (maxCompressedLength(n) !== n + Math.floor(n / 256)) fail(`maxCompressedLength(${n})`);
}

// 3. normalization against the Java arithmetic, in BigInt
const REST = [0, 473195, 504333, 520860, 550000, 700000, 750000, 830000];
function javaNormalize(norm, tableLog, counts, total, maxSymbol) {
  const scale = BigInt(62 - tableLog), step = (1n << 62n) / BigInt(total), vstep = 1n << (scale - 20n);
  let still = 1 << tableLog, largest = 0, largestP = 0;
  const lowThreshold = total >>> tableLog;
  for (let sym = 0; sym <= maxSymbol; sym++) {
    const c = counts[sym];
    if (c === 0) { norm[sym] = 0; continue; }
    if (c <= lowThreshold) { norm[sym] = -1; still--; continue; }
    let p = Number((BigInt(c) * step) >> scale);
    if (p < 8) {
      const delta = BigInt(c) * step - (BigInt(p) << scale);
      if (delta > vstep * BigInt(REST[p])) p++;
    }
    if (p > largestP) largestP = p, largest = sym;
    norm[sym] = p;
    still -= p;
  }
  return -still >= norm[largest] >>> 1 ? 'corner' : (norm[largest] += still, 'main');
}
let checked = 0;
for (let t = 0; t < 20000; t++) {
  const maxSymbol = 1 + rnd(52), tableLog = 5 + rnd(5);
  const counts = new Int32Array(53);
  let total = 0;
  const spread = 1 + rnd(4);
  for (let i = 0; i <= maxSymbol; i++) { const c = rnd(3) === 0 ? 0 : Math.floor(rand() ** spread * (1 + rnd(3000))); counts[i] = c; total += c; }
  counts[maxSymbol] += 1, total += 1;
  const minLog = Math.min(31 - Math.clz32(total - 1) + 1, 31 - Math.clz32(maxSymbol) + 2);
  if (total < 2 || tableLog < minLog || [...counts].some((c) => c === total)) continue;
  const ours = new Int16Array(53), java = new Int16Array(53);
  if (javaNormalize(java, tableLog, counts, total, maxSymbol) !== 'main') continue;
  _normalizeCounts(ours, tableLog, counts, total, maxSymbol);
  checked++;
  if (!same(new Uint8Array(ours.buffer), new Uint8Array(java.buffer))) fail(`normalization ${tableLog} ${total}`, `${ours} vs ${java}`);
}

console.log(`${identical} of ${fixtures} zstd-java frames reproduced byte for byte; ${trips} round trips; ${checked} normalizations checked against BigInt`);
console.log(failures ? `${failures} FAILURES` : 'all passed');
process.exit(failures ? 1 : 0);
