// XXH64 against a straightforward BigInt implementation of the specification.
// XXH64 against node's reference (crypto has no xxh64): check with known vectors and random data vs a BigInt version

import * as Z from '../zstd.mjs';
const M = (1n << 64n) - 1n, P1 = 0x9E3779B185EBCA87n, P2 = 0xC2B2AE3D27D4EB4Fn, P3 = 0x165667B19E3779F9n, P4 = 0x85EBCA77C2B2AE63n, P5 = 0x27D4EB2F165667C5n;
const rotl = (x, r) => ((x << BigInt(r)) | (x >> BigInt(64 - r))) & M;
const rd = (b, p, n) => { let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[p + i]); return v; };
const round = (a, i) => (rotl((a + i * P2) & M, 31) * P1) & M;
function ref(b) { const len = b.length; let p = 0, h;
  if (len >= 32) { let v = [(P1 + P2) & M, P2, 0n, (M + 1n - P1) & M];
    for (; p + 32 <= len; p += 32) for (let j = 0; j < 4; j++) v[j] = round(v[j], rd(b, p + 8 * j, 8));
    h = (rotl(v[0], 1) + rotl(v[1], 7) + rotl(v[2], 12) + rotl(v[3], 18)) & M;
    for (const x of v) h = (((h ^ round(0n, x)) * P1) + P4) & M; } else h = P5;
  h = (h + BigInt(len)) & M;
  for (; p + 8 <= len; p += 8) h = ((rotl(h ^ round(0n, rd(b, p, 8)), 27) * P1) + P4) & M;
  if (p + 4 <= len) { h = ((rotl(h ^ ((rd(b, p, 4) * P1) & M), 23) * P2) + P3) & M; p += 4; }
  for (; p < len; p++) h = (rotl(h ^ ((BigInt(b[p]) * P5) & M), 11) * P1) & M;
  h ^= h >> 33n; h = (h * P2) & M; h ^= h >> 29n; h = (h * P3) & M; h ^= h >> 32n; return Number(h & 0xFFFFFFFFn); }
let bad = 0; for (let n = 0; n < 300; n++) { const b = new Uint8Array(n * 7 + (n % 3)); for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
  if (Z.xxh64js(b, 0, b.length) !== ref(b) || Z.xxh64lo(b, 0, b.length) !== ref(b)) bad++; const s = n % 5; if (b.length > s && Z.xxh64js(b, s, b.length) !== ref(b.subarray(s))) bad++; }
if (Z.xxh64js(new Uint8Array(0), 0, 0) !== 0x51d8e999) bad++;
console.log(`xxh64 (js and ${Z.xxh64Backend()}) vs BigInt reference: ${bad} bad`);
process.exit(bad ? 1 : 0);
