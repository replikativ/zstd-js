// Writes the larger inputs from searches to test/compress-inputs/ (they are
// regenerated rather than committed); run before gen-compress-fixtures.clj.
//   node test/gen-inputs.mjs
import fs from 'node:fs';

const dir = new URL('./compress-inputs/', import.meta.url);
const mulberry32 = (seed) => {
  let s = seed | 0;
  return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};

// stale: a block whose Huffman table is built but not committed (the block
// is stored raw), then blocks that must not reuse that table. zstd-java
// 0.1.13 and aircompressor 3.16 wrote frames libzstd rejects for this.
{
  const rand = mulberry32(7), B = 131072, q = 0.15961, b = new Uint8Array(3 * B);
  for (let i = 0; i < B; i++) b[i] = rand() < q ? Math.floor(rand() * 16) : Math.floor(rand() * 256);
  for (let i = 0; i < 600; i++) b[2 * B + i] = Math.floor(rand() ** 3 * 256);
  fs.writeFileSync(new URL('stale.raw', dir), b);
}

// seq3: 4-byte copies alternating between offsets 5 and 7 -- 32,765
// sequences in the first block, past 0x7F00, so the 3-byte count form
{
  const rand = mulberry32(11);
  for (let i = 0; i < 6; i++) rand(); // the draws of the search's first attempt
  const n = 200000, A = 5, B = 7, b = new Uint8Array(n);
  for (let i = 0; i < B; i++) b[i] = Math.floor(rand() * 256);
  for (let j = B, k = 0; j < n;) { const d = k++ & 1 ? B : A; for (let t = 0; t < 4 && j < n; t++, j++) b[j] = b[j - d]; }
  fs.writeFileSync(new URL('seq3.raw', dir), b);
}
console.log('wrote stale.raw and seq3.raw');
