// Correctness suite. The reference zstd library (node:zlib in Node >= 22.15
// and Bun) is the oracle: it decodes every fixture and compresses the
// variants. Exits non-zero on any failure.
//
//   node test/test.mjs              WebAssembly XXH64
//   node --jitless test/test.mjs    the JavaScript fallback
import fs from 'node:fs';
import zlib from 'node:zlib';
import { decompress, xxh64lo, xxh64js, xxh64Backend, ZstdError } from '../zstd.mjs';

const dir = new URL('./fixtures/', import.meta.url);
const C = zlib.constants;
let failures = 0;
const fail = (what, detail) => { failures++; console.log('FAIL', what, detail ?? ''); };
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)) === 0;

let seed = 7;
const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;

function check(name, frame, raw) {
  try {
    if (!same(decompress(frame), raw)) fail(name, 'wrong bytes');
  } catch (e) { fail(name, e.message); }
  try {
    const out = new Uint8Array(raw.length + 37);
    if (!same(decompress(frame, out), raw)) fail(name + ' (given buffer)', 'wrong bytes');
  } catch (e) { fail(name + ' (given buffer)', e.message); }
}

// 1. frames written by zstd-java, with checksums
const fixtures = fs.readdirSync(dir).filter((f) => f.endsWith('.zst')).sort()
  .map((f) => { const frame = new Uint8Array(fs.readFileSync(new URL(f, dir))); return { name: f, frame, raw: new Uint8Array(zlib.zstdDecompressSync(frame)) }; });
for (const x of fixtures) check(x.name, x.frame, x.raw);

// 2. the reference encoder: levels, checksum on/off, content size on/off
let variants = 0;
for (const x of fixtures) {
  if (x.raw.length > 1 << 20) continue;
  for (const level of [1, 3, 9, 19]) for (const ck of [0, 1]) for (const size of [0, 1]) {
    const frame = new Uint8Array(zlib.zstdCompressSync(x.raw, { params: {
      [C.ZSTD_c_compressionLevel]: level, [C.ZSTD_c_checksumFlag]: ck, [C.ZSTD_c_contentSizeFlag]: size } }));
    check(`${x.name} level ${level} checksum ${ck} size ${size}`, frame, x.raw);
    variants++;
  }
}

// 3. concatenated frames with a skippable frame between them
for (let i = 0; i + 1 < fixtures.length; i += 2) {
  const a = fixtures[i], b = fixtures[i + 1];
  const skip = new Uint8Array([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
  check(`${a.name} + skippable + ${b.name}`, new Uint8Array(Buffer.concat([a.frame, skip, b.frame])), new Uint8Array(Buffer.concat([a.raw, b.raw])));
}

// 4. bit flips in checksummed frames never decode to wrong bytes silently
let rejected = 0;
for (let t = 0; t < 2000; t++) {
  const x = fixtures[rnd(fixtures.length)];
  if (x.frame.length < 9) continue;
  const f = Uint8Array.from(x.frame);
  f[rnd(f.length)] ^= 1 << rnd(8);
  try {
    if (!same(decompress(f), x.raw)) fail(`bit flip in ${x.name}`, 'decoded to wrong bytes');
  } catch (e) {
    if (e instanceof ZstdError) rejected++;
    else fail(`bit flip in ${x.name}`, `${e.constructor.name}: ${e.message}`);
  }
}

// 5. fuzz: random damage and truncation end in a result or a ZstdError
for (let t = 0; t < 3000; t++) {
  const x = fixtures[rnd(fixtures.length)];
  let f = Uint8Array.from(x.frame);
  for (let k = 1 + rnd(6); k > 0; k--) if (f.length) f[rnd(f.length)] = rnd(256);
  if (t % 4 == 3) f = f.subarray(0, rnd(f.length + 1));
  try { decompress(f); } catch (e) { if (!(e instanceof ZstdError)) fail(`fuzz ${x.name}`, `${e.constructor.name}: ${e.message}`); }
}

// 5b. A corrupt Huffman weight table whose FSE states take 0 bits: the weight
// loop never advanced and decoding hung (found by differential fuzzing). It
// must fail, and fast.
{
  const f = new Uint8Array(fs.readFileSync(new URL('./regressions/huffman-weights-zero-bit-states.zst', import.meta.url)));
  const t = Date.now();
  try { decompress(f); fail('zero-bit Huffman weight states', 'decoded'); }
  catch (e) { if (!(e instanceof ZstdError)) fail('zero-bit Huffman weight states', `${e.constructor.name}: ${e.message}`); }
  if (Date.now() - t > 1000) fail('zero-bit Huffman weight states', `took ${Date.now() - t} ms`);
}

// 5c. A 16-byte frame declaring 2^32 bytes of content: the output used to be
// allocated at the declared size before decoding. It must fail with the size
// mismatch, without that allocation (try it under `ulimit -v`).
{
  const f = new Uint8Array(fs.readFileSync(new URL('./regressions/declared-size-2pow32.zst', import.meta.url)));
  try { decompress(f); fail('declared size 2^32', 'decoded'); }
  catch (e) { if (!(e instanceof ZstdError) || !/content size/.test(e.message)) fail('declared size 2^32', `${e.constructor.name}: ${e.message}`); }
}

// 6. zstd's golden vectors (test/golden, BSD) and decoder rules
const golden = new URL('./golden/', import.meta.url);
for (const f of fs.readdirSync(new URL('decompression/', golden))) {
  const b = new Uint8Array(fs.readFileSync(new URL(`decompression/${f}`, golden)));
  check(`golden ${f}`, b, new Uint8Array(zlib.zstdDecompressSync(b)));
}
const rejects = (name, b) => {
  try { decompress(b); fail(name, 'accepted'); }
  catch (e) { if (!(e instanceof ZstdError)) fail(name, `${e.constructor.name}: ${e.message}`); }
};
for (const f of fs.readdirSync(new URL('decompression-errors/', golden)).filter((f) => f.endsWith('.zst'))) {
  rejects(`golden error ${f}`, new Uint8Array(fs.readFileSync(new URL(`decompression-errors/${f}`, golden))));
}
{
  // a 2 KiB raw block in a frame with a 1 KiB window (RFC 8878 3.1.1.2.4)
  const h = 1 + (2048 << 3), f = new Uint8Array(9 + 2048);
  f.set([0x28, 0xb5, 0x2f, 0xfd, 0, 0, h & 255, (h >> 8) & 255, h >> 16]);
  rejects('block larger than the window', f);
  // a byte after the last frame
  const x = fixtures.find((x) => x.raw.length > 100).frame;
  rejects('trailing byte', new Uint8Array(Buffer.concat([x, Buffer.from([2])])));
}
{
  // hand-built edge frames (test/edge/README.md), shared with zstd-java
  const edge = (f) => new Uint8Array(fs.readFileSync(new URL(`./edge/${f}`, import.meta.url)));
  rejects('compressed block larger than the window', edge('e13b_win1k_cblock_1025_INVALID.zst'));
  rejects('block decoding to more than the window', edge('e14_win1k_decoded_1031_INVALID.zst'));
  rejects('data after a 1-byte zero sequence count', edge('e09c_zeroseq_extra_INVALID.zst'));
  rejects('treeless block in a frame without a Huffman table', edge('huffman-table-per-frame_INVALID.zst'));
  const e10 = edge('e10_repeat_rle_tables.zst');
  check('repeated RLE tables, two-byte sequences section', e10, new Uint8Array(zlib.zstdDecompressSync(e10)));
  if (decompress(new Uint8Array(0)).length !== 0) fail('empty input', 'not empty');
}

// 7. XXH64: the live backend against the JavaScript one and known values
if (xxh64lo(new Uint8Array(0), 0, 0) !== 0x51d8e999) fail('xxh64 of empty input');
for (let n = 0; n < 300; n++) {
  const b = new Uint8Array(n * 13 + (n % 5));
  for (let i = 0; i < b.length; i++) b[i] = rnd(256);
  const s = b.length ? n % Math.min(7, b.length) : 0;
  if (xxh64lo(b, s, b.length) !== xxh64js(b, s, b.length)) fail(`xxh64 length ${b.length} offset ${s}`);
}
const backend = xxh64Backend(), want = typeof WebAssembly === 'object' ? 'wasm' : 'js';
if (backend !== want) fail('xxh64 backend', `${backend}, expected ${want}`);

console.log(`${fixtures.length} fixtures, ${variants} reference variants, ${2000} bit flips (${rejected} rejected), 3000 fuzz cases; xxh64 backend ${backend}`);
console.log(failures ? `${failures} FAILURES` : 'all passed');
process.exit(failures ? 1 : 0);
