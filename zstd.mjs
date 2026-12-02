/*! Zstandard decoder in plain JavaScript.
 * Derived from fzstd 0.1.1 by Arjun Barrett (MIT License, Copyright (c) 2020
 * Arjun Barrett, https://github.com/101arrowz/fzstd); the decoding loops,
 * tables and bit reading are rewritten, and frame checksums are verified. */

const u8 = Uint8Array, i32 = Int32Array;

export class ZstdError extends Error {}
function err(msg) { throw new ZstdError(msg || 'invalid zstd data'); }

// index of the highest set bit, v > 0
const hib = (v) => 31 - Math.clz32(v);

// ---------------------------------------------------------------- code tables

const LL_BASE = new i32([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32,
  40, 48, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]);
const LL_BITS = new u8([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9,
  10, 11, 12, 13, 14, 15, 16]);
const ML_BASE = new i32(53), ML_BITS = new u8(53);
{
  const b = [35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051, 4099, 8195, 16387, 32771, 65539];
  const n = [1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  for (let i = 0; i < 32; ++i) ML_BASE[i] = i + 3;
  for (let i = 0; i < 21; ++i) ML_BASE[32 + i] = b[i], ML_BITS[32 + i] = n[i];
}
// offset codes above 30 cannot address a window the format allows
const OF_BASE = new i32(31), OF_BITS = new u8(31);
for (let i = 0; i < 31; ++i) OF_BASE[i] = 1 << i, OF_BITS[i] = i;

// ------------------------------------------------------------------ FSE tables

// scratch: normalized counts, then the decoding table they spread into
const NORM = new Int16Array(256 + 8);
const NEXT = new Uint16Array(256 + 8);
const FSYM = new u8(512), FNB = new u8(512), FNS = new Uint16Array(512);
let ncLog = 0, ncSyms = 0;

// Reads an FSE table description at byte bt into NORM; returns the next byte.
function readNCount(dat, bt, maxLog, maxSym) {
  const al = (dat[bt] & 15) + 5;
  if (al > maxLog) err('FSE accuracy too high');
  const sz = 1 << al;
  let tpos = (bt << 3) + 4, probs = sz, sym = -1;
  while (sym < 255 && probs > 0) {
    const bits = hib(probs + 1), cbt = tpos >> 3, msk = (1 << (bits + 1)) - 1;
    let val = ((dat[cbt] | (dat[cbt + 1] << 8) | (dat[cbt + 2] << 16)) >> (tpos & 7)) & msk;
    const msk1fb = (1 << bits) - 1, msv = msk - probs - 1, sval = val & msk1fb;
    if (sval < msv) tpos += bits, val = sval;
    else {
      tpos += bits + 1;
      if (val > msk1fb) val -= msv;
    }
    NORM[++sym] = --val;
    if (val == -1) --probs;
    else probs -= val;
    if (!val) {
      let re;
      do {
        const rbt = tpos >> 3;
        re = ((dat[rbt] | (dat[rbt + 1] << 8)) >> (tpos & 7)) & 3;
        tpos += 2;
        for (let k = 0; k < re && sym < 255; ++k) NORM[++sym] = 0;
      } while (re == 3);
    }
  }
  if (sym > maxSym || probs) err();
  ncLog = al, ncSyms = sym + 1;
  return (tpos + 7) >> 3;
}

// Spreads NORM into FSYM/FNB/FNS: symbol, state bits and next-state base.
function buildFSE(al, nsyms) {
  const sz = 1 << al;
  let high = sz - 1;
  for (let s = 0; s < nsyms; ++s) {
    const c = NORM[s];
    if (c == -1) FSYM[high--] = s, NEXT[s] = 1;
    else NEXT[s] = c;
  }
  const step = (sz >> 1) + (sz >> 3) + 3, mask = sz - 1;
  let pos = 0;
  for (let s = 0; s < nsyms; ++s) {
    const c = NORM[s];
    for (let i = 0; i < c; ++i) {
      FSYM[pos] = s;
      do pos = (pos + step) & mask; while (pos > high);
    }
  }
  if (pos) err();
  for (let u = 0; u < sz; ++u) {
    const ns = NEXT[FSYM[u]]++, nb = al - hib(ns);
    FNB[u] = nb, FNS[u] = (ns << nb) - sz;
  }
}

// A sequence decoding table, two ints per state:
//   [2u] baseline value, [2u+1] extra bits | state bits << 8 | next state << 16
function seqTable(T, al, base, bits) {
  const sz = 1 << al, nb = base.length;
  for (let u = 0; u < sz; ++u) {
    const s = FSYM[u];
    if (s >= nb) err();
    T[u << 1] = base[s];
    T[(u << 1) | 1] = bits[s] | (FNB[u] << 8) | (FNS[u] << 16);
  }
}

function predefined(norm, al, base, bits) {
  for (let i = 0; i < norm.length; ++i) NORM[i] = norm[i];
  buildFSE(al, norm.length);
  const T = new i32(2 << al);
  seqTable(T, al, base, bits);
  return T;
}

const PRE_LL = predefined([4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1,
  1, 1, 1, -1, -1, -1, -1], 6, LL_BASE, LL_BITS);
const PRE_ML = predefined([1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1], 6, ML_BASE, ML_BITS);
const PRE_OF = predefined([1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1,
  -1], 5, OF_BASE, OF_BITS);

// --------------------------------------------------------------- decoder state
// One decoder per module: JavaScript runs a call to completion, and a frame's
// blocks share these (repeat offsets, repeated tables, the Huffman table).

const LLW = new i32(1024), MLW = new i32(1024), OFW = new i32(512);
const LLR = new i32(2), MLR = new i32(2), OFR = new i32(2);
let LLt = PRE_LL, MLt = PRE_ML, OFt = PRE_OF, LLl = 6, MLl = 6, OFl = 5, seqOk = false;
// Huffman table: symbol | bits << 8, indexed by the next hufLog bits
const HT = new Uint16Array(2048), HT32 = new Uint32Array(HT.buffer);
let hufLog = 0, hufOk = false;
const W = new u8(257), RC = new Uint32Array(16), RI = new Uint32Array(16);
let r0 = 1, r1 = 4, r2 = 8, fs0 = 0;
// literals of the current block; 32 spare bytes keep 16-byte over-reads inside
const LB = new u8(131072 + 32), LBV = new DataView(LB.buffer);

// Reads a Huffman tree description at bt into HT; returns the next byte.
function readHuffman(dat, bt) {
  const hb0 = dat[bt];
  let wc;
  if (hb0 < 128) {
    // weights are FSE coded, two interleaved states, read backwards
    const ebt = readNCount(dat, bt + 1, 6, 255);
    buildFSE(ncLog, ncSyms);
    const last = bt + hb0, epos = ebt << 3, lb = dat[last];
    if (!lb || last <= ebt - 1) err();
    let st1 = 0, st2 = 0, b1 = ncLog, b2 = ncLog;
    let fpos = (last << 3) + hib(lb);
    // both initial states must be in the stream (libzstd: a truncated state
    // is corruption, zstd's truncated_huff_state.zst)
    if (fpos - 2 * ncLog < epos) err();
    wc = -1;
    // At most 255 weights. The bound also ends the loop: a state can take
    // 0 bits, so on corrupt input fpos alone may never reach epos.
    for (;;) {
      fpos -= b1;
      if (fpos < epos) break;
      let c = fpos >> 3;
      st1 += ((dat[c] | (dat[c + 1] << 8)) >> (fpos & 7)) & ((1 << b1) - 1);
      if (++wc > 254) err();
      W[wc] = FSYM[st1];
      fpos -= b2;
      if (fpos < epos) break;
      c = fpos >> 3;
      st2 += ((dat[c] | (dat[c + 1] << 8)) >> (fpos & 7)) & ((1 << b2) - 1);
      if (++wc > 254) err();
      W[wc] = FSYM[st2];
      b1 = FNB[st1], st1 = FNS[st1], b2 = FNB[st2], st2 = FNS[st2];
    }
    if (++wc > 255) err();
    bt = last + 1;
  } else {
    wc = hb0 - 127;
    for (let i = 0; i < wc; i += 2) {
      const b = dat[++bt];
      W[i] = b >> 4, W[i + 1] = b & 15;
    }
    ++bt;
  }
  // counts per weight and the weight sum in one pass
  RC.fill(0);
  let wes = 0;
  for (let i = 0; i < wc; ++i) {
    const w = W[i];
    if (w > 11) err();
    ++RC[w];
    wes += (1 << w) >> 1;
  }
  if (!wes) err();
  const mb = hib(wes) + 1;
  if (mb > 11) err();
  const ts = 1 << mb, rem = ts - wes;
  if (rem & (rem - 1)) err();
  const lw = hib(rem) + 1;
  W[wc] = lw, ++RC[lw];
  // A symbol of weight w takes 2^(w-1) entries; weight 1 (the longest
  // code) comes first. In a complete code each run starts at a multiple of
  // its length, so runs of 2 or more fill whole 32-bit pairs.
  let at = 0;
  for (let w = 1; w <= mb; ++w) RI[w] = at, at += RC[w] << (w - 1);
  if (at != ts) err();
  for (let i = 0, ns = wc + 1; i < ns; ++i) {
    const w = W[i];
    if (!w) continue;
    const c = RI[w], v = i | ((mb + 1 - w) << 8);
    if (w == 1) {
      HT[c] = v;
      RI[1] = c + 1;
    } else {
      const k = 1 << (w - 1), vv = v | (v << 16);
      RI[w] = c + k;
      for (let j = c >> 1, e = (c + k) >> 1; j < e; ++j) HT32[j] = vv;
    }
  }
  hufLog = mb, hufOk = true;
  return bt;
}

// ------------------------------------------------------------------- Huffman

// Unconsumed bits of a backward stream [s, e): everything below its end mark.
function streamBits(dat, s, e) {
  if (e <= s) err();
  const lb = dat[e - 1];
  if (!lb) err();
  return ((e - 1 - s) << 3) + hib(lb);
}

// Decodes symbols into out[o, oe) from the stream at byte s with p bits left.
// Window refills read 4 bytes at s + lo/8 with p - lo in [25, 32]; since
// p <= 8 * len - 1, those stay inside the stream.
function hufTail(dat, dv, s, p, out, o, oe, mb) {
  const T = HT, mask = (1 << mb) - 1;
  let lo = 0x7FFFFFFF, w = 0;
  while (o < oe && p >= 25) {
    if (p - mb < lo) lo = (p - 25) & -8, w = dv.getInt32(s + (lo >> 3), true);
    const x = T[(w >>> (p - mb - lo)) & mask];
    out[o++] = x;
    p -= x >> 8;
  }
  if (o < oe) {
    // the last bits: what lies below the stream reads as zeros
    const v = dat[s] | (dat[s + 1] << 8) | (dat[s + 2] << 16) | (dat[s + 3] << 24);
    while (o < oe) {
      if (p <= 0) err();
      const x = T[(p >= mb ? v >>> (p - mb) : v << (mb - p)) & mask];
      out[o++] = x;
      p -= x >> 8;
    }
  }
  if (p) err();
}

function huf4(dat, dv, bt, se, out, o1, oe, mb) {
  const s1 = bt + 6, s2 = s1 + (dat[bt] | (dat[bt + 1] << 8)), s3 = s2 + (dat[bt + 2] | (dat[bt + 3] << 8));
  const s4 = s3 + (dat[bt + 4] | (dat[bt + 5] << 8));
  if (s4 >= se) err();
  const seg = (oe - o1 + 3) >> 2, e1 = o1 + seg, e2 = e1 + seg, e3 = e2 + seg;
  if (e3 > oe) err();
  let p1 = streamBits(dat, s1, s2), p2 = streamBits(dat, s2, s3), p3 = streamBits(dat, s3, s4), p4 = streamBits(dat, s4, se);
  let o2 = e1, o3 = e2, o4 = e3;
  const T = HT, mask = (1 << mb) - 1;
  // Each refill leaves at least 25 bits: two symbols of at most 11 bits.
  // Stream 4 is the shortest, so its output bounds all four.
  while (o4 + 2 <= oe && p1 >= 25 && p2 >= 25 && p3 >= 25 && p4 >= 25) {
    const l1 = (p1 - 25) & -8, l2 = (p2 - 25) & -8, l3 = (p3 - 25) & -8, l4 = (p4 - 25) & -8;
    const w1 = dv.getInt32(s1 + (l1 >> 3), true), w2 = dv.getInt32(s2 + (l2 >> 3), true);
    const w3 = dv.getInt32(s3 + (l3 >> 3), true), w4 = dv.getInt32(s4 + (l4 >> 3), true);
    let x1 = T[(w1 >>> (p1 - mb - l1)) & mask], x2 = T[(w2 >>> (p2 - mb - l2)) & mask];
    let x3 = T[(w3 >>> (p3 - mb - l3)) & mask], x4 = T[(w4 >>> (p4 - mb - l4)) & mask];
    out[o1] = x1, out[o2] = x2, out[o3] = x3, out[o4] = x4;
    p1 -= x1 >> 8, p2 -= x2 >> 8, p3 -= x3 >> 8, p4 -= x4 >> 8;
    x1 = T[(w1 >>> (p1 - mb - l1)) & mask], x2 = T[(w2 >>> (p2 - mb - l2)) & mask];
    x3 = T[(w3 >>> (p3 - mb - l3)) & mask], x4 = T[(w4 >>> (p4 - mb - l4)) & mask];
    out[o1 + 1] = x1, out[o2 + 1] = x2, out[o3 + 1] = x3, out[o4 + 1] = x4;
    p1 -= x1 >> 8, p2 -= x2 >> 8, p3 -= x3 >> 8, p4 -= x4 >> 8;
    o1 += 2, o2 += 2, o3 += 2, o4 += 2;
  }
  hufTail(dat, dv, s1, p1, out, o1, e1, mb);
  hufTail(dat, dv, s2, p2, out, o2, e2, mb);
  hufTail(dat, dv, s3, p3, out, o3, e3, mb);
  hufTail(dat, dv, s4, p4, out, o4, oe, mb);
}

// ------------------------------------------------------------------- blocks

// Copies n literal bytes; lit is the input (raw literals) or out (decoded).
function copyLit(lit, lp, out, op, n) {
  out.set(lit.subarray(lp, lp + n), op);
}

// Decodes the compressed block dat[bt, ebt) to out (ov its DataView) at op,
// not past re. Short copies move 4 bytes at a time and may write up to 15
// bytes past their end, which later output overwrites; they run only where
// that stays inside out.
function decodeBlock(dat, dv, bt, ebt, out, ov, op, re) {
  const b0 = dat[bt], lbt = b0 & 3, sf = (b0 >> 2) & 3;
  let lss = b0 >> 4, lcs = 0;
  if (lbt < 2) {
    if (sf & 1) {
      lss |= dat[++bt] << 4;
      if (sf & 2) lss |= dat[++bt] << 12;
    } else lss = b0 >> 3;
  } else if (sf < 2) {
    lss |= (dat[++bt] & 63) << 4;
    lcs = (dat[bt] >> 6) | (dat[++bt] << 2);
  } else if (sf == 2) {
    lss |= (dat[++bt] << 4) | ((dat[++bt] & 3) << 12);
    lcs = (dat[bt] >> 2) | (dat[++bt] << 6);
  } else {
    lss |= (dat[++bt] << 4) | ((dat[++bt] & 63) << 12);
    lcs = (dat[bt] >> 6) | (dat[++bt] << 2) | (dat[++bt] << 10);
  }
  ++bt;
  let lit = LB, lv = LBV, lp = 0, le = lss;
  if (lbt == 0) {
    lit = dat, lv = dv, lp = bt, le = bt += lss;
    if (le > ebt) err();
  } else {
    if (lss > 131072) err();
    if (lbt == 1) LB.fill(dat[bt++], 0, lss);
    else {
      if (lbt == 2) {
        const b = bt;
        bt = readHuffman(dat, bt);
        lcs -= bt - b;
      } else if (!hufOk) err();
      const se = bt + lcs;
      if (lcs < 1 || se > ebt) err();
      if (sf) huf4(dat, dv, bt, se, LB, 0, lss, hufLog);
      else hufTail(dat, dv, bt, streamBits(dat, bt, se), LB, 0, lss, hufLog);
      bt = se;
    }
  }
  if (bt >= ebt) err();
  let ns = dat[bt++];
  if (ns > 127) {
    if (ns == 255) ns = (dat[bt] | (dat[bt + 1] << 8)) + 0x7F00, bt += 2;
    else ns = ((ns - 128) << 8) | dat[bt++];
  }
  if (!ns) {
    // no sequences (the 2-byte form may say 0 too): the block ends here
    if (bt != ebt) err();
    copyLit(lit, lp, out, op, lss);
    return op + lss;
  }
  const scm = dat[bt++];
  if (scm & 3) err();
  let m = scm >> 6;
  if (m == 0) LLt = PRE_LL, LLl = 6;
  else if (m == 1) {
    const s = dat[bt++];
    if (s > 35) err();
    LLR[0] = LL_BASE[s], LLR[1] = LL_BITS[s], LLt = LLR, LLl = 0;
  } else if (m == 2) {
    bt = readNCount(dat, bt, 9, 35);
    buildFSE(ncLog, ncSyms);
    seqTable(LLW, ncLog, LL_BASE, LL_BITS);
    LLt = LLW, LLl = ncLog;
  } else if (!seqOk) err();
  m = (scm >> 4) & 3;
  if (m == 0) OFt = PRE_OF, OFl = 5;
  else if (m == 1) {
    const s = dat[bt++];
    if (s > 30) err();
    OFR[0] = OF_BASE[s], OFR[1] = OF_BITS[s], OFt = OFR, OFl = 0;
  } else if (m == 2) {
    bt = readNCount(dat, bt, 8, 31);
    buildFSE(ncLog, ncSyms);
    seqTable(OFW, ncLog, OF_BASE, OF_BITS);
    OFt = OFW, OFl = ncLog;
  } else if (!seqOk) err();
  m = (scm >> 2) & 3;
  if (m == 0) MLt = PRE_ML, MLl = 6;
  else if (m == 1) {
    const s = dat[bt++];
    if (s > 52) err();
    MLR[0] = ML_BASE[s], MLR[1] = ML_BITS[s], MLt = MLR, MLl = 0;
  } else if (m == 2) {
    bt = readNCount(dat, bt, 9, 52);
    buildFSE(ncLog, ncSyms);
    seqTable(MLW, ncLog, ML_BASE, ML_BITS);
    MLt = MLW, MLl = ncLog;
  } else if (!seqOk) err();
  seqOk = true;

  // The sequence bitstream [bt, ebt), read backwards. Bits [p0, pos) are
  // unread; win holds the 32 bits from lo, a byte boundary. A refill leaves
  // pos - lo in [25, 32] (and reads at most up to ebt), so any field of at
  // most 25 bits needs one refill check.
  if (bt >= ebt) err();
  const lb = dat[ebt - 1];
  if (!lb) err();
  const LT = LLt, MT = MLt, OT = OFt, p0 = bt << 3, f0 = fs0, olim = out.length - 16, llim = lit.length - 16;
  let pos = ((ebt - 1) << 3) + hib(lb), lo = (pos - 25) & -8;
  if (lo < 0) lo = 0;
  let win = dv.getInt32(lo >> 3, true), n = LLl;
  if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
  pos -= n;
  let ls = (win >>> (pos - lo)) & ((1 << n) - 1);
  n = OFl;
  if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
  pos -= n;
  let os = (win >>> (pos - lo)) & ((1 << n) - 1);
  n = MLl;
  if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
  pos -= n;
  let ms = (win >>> (pos - lo)) & ((1 << n) - 1);
  let a = r0, b = r1, c = r2;
  for (;;) {
    const li = LT[(ls << 1) | 1], mi = MT[(ms << 1) | 1], oi = OT[(os << 1) | 1];
    let off;
    n = oi & 255;
    if (n > 25) {
      const hn = n - 25;
      if (pos - hn < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
      pos -= hn;
      const hv = (win >>> (pos - lo)) & ((1 << hn) - 1);
      if (pos - 25 < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
      pos -= 25;
      off = OT[os << 1] + hv * 33554432 + ((win >>> (pos - lo)) & 33554431);
    } else {
      if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
      pos -= n;
      off = OT[os << 1] + ((win >>> (pos - lo)) & ((1 << n) - 1));
    }
    n = mi & 255;
    if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
    pos -= n;
    let ml = MT[ms << 1] + ((win >>> (pos - lo)) & ((1 << n) - 1));
    n = li & 255;
    if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
    pos -= n;
    const ll = LT[ls << 1] + ((win >>> (pos - lo)) & ((1 << n) - 1));
    if (--ns) {
      n = (li >> 8) & 255;
      if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
      pos -= n;
      ls = (li >>> 16) + ((win >>> (pos - lo)) & ((1 << n) - 1));
      n = (mi >> 8) & 255;
      if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
      pos -= n;
      ms = (mi >>> 16) + ((win >>> (pos - lo)) & ((1 << n) - 1));
      n = (oi >> 8) & 255;
      if (pos - n < lo) { lo = (pos - 25) & -8; if (lo < 0) lo = 0; win = dv.getInt32(lo >> 3, true); }
      pos -= n;
      os = (oi >>> 16) + ((win >>> (pos - lo)) & ((1 << n) - 1));
    }
    if (off > 3) c = b, b = a, a = off -= 3;
    else {
      const idx = ll ? off - 1 : off;
      if (idx) {
        off = idx == 3 ? a - 1 : idx == 1 ? b : c;
        if (idx > 1) c = b;
        b = a, a = off;
      } else off = a;
    }
    if (ll <= 16 && op <= olim && lp <= llim) {
      if (ll) {
        ov.setInt32(op, lv.getInt32(lp, true), true);
        ov.setInt32(op + 4, lv.getInt32(lp + 4, true), true);
        if (ll > 8) {
          ov.setInt32(op + 8, lv.getInt32(lp + 8, true), true);
          ov.setInt32(op + 12, lv.getInt32(lp + 12, true), true);
        }
      }
    } else if (ll < 16) {
      for (let i = 0; i < ll; ++i) out[op + i] = lit[lp + i];
    } else copyLit(lit, lp, out, op, ll);
    op += ll, lp += ll;
    if ((off - 1) >>> 0 >= op - f0) err('match distance too far back');
    const src = op - off;
    if (off >= 4 && ml <= 64 && op + ml <= olim) {
      // 4-byte steps read only bytes written before them when off >= 4
      ov.setInt32(op, ov.getInt32(src, true), true);
      ov.setInt32(op + 4, ov.getInt32(src + 4, true), true);
      for (let i = 8; i < ml; i += 4) ov.setInt32(op + i, ov.getInt32(src + i, true), true);
    } else if (ml < 16) {
      for (let i = 0; i < ml; ++i) out[op + i] = out[src + i];
    } else if (off >= ml) out.copyWithin(op, src, src + ml);
    else {
      // overlapping: repeat the period, each copy reading only written bytes
      let d = op, r = ml;
      while (r > 0) {
        const k = r < d - src ? r : d - src;
        out.copyWithin(d, src, src + k);
        d += k, r -= k;
      }
    }
    op += ml;
    if (!ns) break;
  }
  if (pos != p0) err();
  r0 = a, r1 = b, r2 = c;
  const rl = le - lp;
  if (rl < 0) err();
  copyLit(lit, lp, out, op, rl);
  op += rl;
  if (op > re) err();
  return op;
}

// --------------------------------------------------------------------- XXH64
// 64-bit arithmetic on (high, low) int32 halves; results in H, L.

let H = 0, L = 0;
const STRIPE = new Int32Array(8);
const P1H = 0x9E3779B1 | 0, P1L = 0x85EBCA87 | 0, P2H = 0xC2B2AE3D | 0, P2L = 0x27D4EB4F | 0;
const P3H = 0x165667B1 | 0, P3L = 0x9E3779F9 | 0, P4H = 0x85EBCA77 | 0, P4L = 0xC2B2AE63 | 0;
const P5H = 0x27D4EB2F | 0, P5L = 0x165667C5 | 0;

function mul(ah, al, bh, bl) {
  const a0 = al & 0xFFFF, a1 = al >>> 16, b0 = bl & 0xFFFF, b1 = bl >>> 16;
  const p01 = Math.imul(a0, b1), p10 = Math.imul(a1, b0);
  const mid = (Math.imul(a0, b0) >>> 16) + (p01 & 0xFFFF) + (p10 & 0xFFFF);
  H = (Math.imul(a1, b1) + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16) + Math.imul(ah, bl) + Math.imul(al, bh)) | 0;
  L = Math.imul(al, bl);
}

function add(ah, al, bh, bl) {
  const l = (al + bl) | 0;
  L = l;
  H = (ah + bh + ((l >>> 0) < (al >>> 0) ? 1 : 0)) | 0;
}

function rotl(h, l, r) {
  H = (h << r) | (l >>> (32 - r));
  L = (l << r) | (h >>> (32 - r));
}

// acc = rotl(acc + input * P2, 31) * P1
function round(ah, al, ih, il) {
  mul(ih, il, P2H, P2L);
  add(ah, al, H, L);
  rotl(H, L, 31);
  mul(H, L, P1H, P1L);
}

// h = (h ^ round(0, v)) * P1 + P4
function merge(hh, hl, vh, vl) {
  round(0, 0, vh, vl);
  mul(hh ^ H, hl ^ L, P1H, P1L);
  add(H, L, P4H, P4L);
}

// Low 32 bits of XXH64(b[s, e), seed 0), as the zstd frame checksum stores it.
// Uses the WebAssembly version when the environment allows it.
export function xxh64lo(b, s, e) {
  const X = xxWasm();
  if (!X) return xxh64js(b, s, e);
  const n = e - s;
  if (n > xxMem.length) X['memory'].grow(Math.ceil((n - xxMem.length) / 65536)), xxMem = new u8(X['memory'].buffer);
  xxMem.set(b.subarray(s, e));
  return X['h'](0, n) >>> 0;
}

// XXH64 in plain JavaScript, for environments without WebAssembly.
export function xxh64js(b, s, e) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), len = e - s;
  let hh, hl, p = s;
  if (len >= 32) {
    add(P1H, P1L, P2H, P2L);
    let v1h = H, v1l = L, v2h = P2H, v2l = P2L, v3h = 0, v3l = 0;
    add(~P1H, ~P1L, 0, 1);
    let v4h = H, v4l = L;
    // the stripe loop, rounds inlined: acc = rotl(acc + lane * P2, 31) * P1
    const P2a = P2L & 0xFFFF, P2b = P2L >>> 16, P1a = P1L & 0xFFFF, P1b = P1L >>> 16;
    const V = STRIPE;
    V[0] = v1h, V[1] = v1l, V[2] = v2h, V[3] = v2l, V[4] = v3h, V[5] = v3l, V[6] = v4h, V[7] = v4l;
    for (const lim = e - 32; p <= lim; p += 32) {
      for (let j = 0; j < 8; j += 2) {
        const il = dv.getInt32(p + (j << 2), true), ih = dv.getInt32(p + (j << 2) + 4, true);
        // m = lane * P2
        let a0 = il & 0xFFFF, a1 = il >>> 16, x = Math.imul(a0, P2b), y = Math.imul(a1, P2a);
        let mid = (Math.imul(a0, P2a) >>> 16) + (x & 0xFFFF) + (y & 0xFFFF);
        const mh = (Math.imul(a1, P2b) + (x >>> 16) + (y >>> 16) + (mid >>> 16) + Math.imul(ih, P2L) + Math.imul(il, P2H)) | 0;
        const ml = Math.imul(il, P2L);
        // acc += m
        const ol = V[j + 1];
        let vl = (ol + ml) | 0, vh = (V[j] + mh + ((vl >>> 0) < (ol >>> 0) ? 1 : 0)) | 0;
        // rotl 31
        const t = vh;
        vh = (vh << 31) | (vl >>> 1), vl = (vl << 31) | (t >>> 1);
        // acc *= P1
        a0 = vl & 0xFFFF, a1 = vl >>> 16, x = Math.imul(a0, P1b), y = Math.imul(a1, P1a);
        mid = (Math.imul(a0, P1a) >>> 16) + (x & 0xFFFF) + (y & 0xFFFF);
        V[j] = (Math.imul(a1, P1b) + (x >>> 16) + (y >>> 16) + (mid >>> 16) + Math.imul(vh, P1L) + Math.imul(vl, P1H)) | 0;
        V[j + 1] = Math.imul(vl, P1L);
      }
    }
    v1h = V[0], v1l = V[1], v2h = V[2], v2l = V[3], v3h = V[4], v3l = V[5], v4h = V[6], v4l = V[7];
    rotl(v1h, v1l, 1); hh = H, hl = L;
    rotl(v2h, v2l, 7); add(hh, hl, H, L); hh = H, hl = L;
    rotl(v3h, v3l, 12); add(hh, hl, H, L); hh = H, hl = L;
    rotl(v4h, v4l, 18); add(hh, hl, H, L); hh = H, hl = L;
    merge(hh, hl, v1h, v1l); hh = H, hl = L;
    merge(hh, hl, v2h, v2l); hh = H, hl = L;
    merge(hh, hl, v3h, v3l); hh = H, hl = L;
    merge(hh, hl, v4h, v4l); hh = H, hl = L;
  } else hh = P5H, hl = P5L;
  add(hh, hl, Math.floor(len / 4294967296) | 0, len | 0); hh = H, hl = L;
  for (; p + 8 <= e; p += 8) {
    round(0, 0, dv.getInt32(p + 4, true), dv.getInt32(p, true));
    rotl(hh ^ H, hl ^ L, 27);
    mul(H, L, P1H, P1L);
    add(H, L, P4H, P4L); hh = H, hl = L;
  }
  if (p + 4 <= e) {
    mul(0, dv.getInt32(p, true), P1H, P1L);
    rotl(hh ^ H, hl ^ L, 23);
    mul(H, L, P2H, P2L);
    add(H, L, P3H, P3L); hh = H, hl = L;
    p += 4;
  }
  for (; p < e; ++p) {
    mul(0, b[p], P5H, P5L);
    rotl(hh ^ H, hl ^ L, 11);
    mul(H, L, P1H, P1L); hh = H, hl = L;
  }
  hl ^= hh >>> 1;
  mul(hh, hl, P2H, P2L); hh = H, hl = L;
  hl ^= (hl >>> 29) | (hh << 3), hh ^= hh >>> 29;
  mul(hh, hl, P3H, P3L); hh = H, hl = L;
  return (hl ^ hh) >>> 0;
}

// XXH64 compiled to WebAssembly (837 bytes; source and build in xxh64/): 64-bit integer
// arithmetic at native speed. Compiled on first use; if WebAssembly is absent
// or forbidden (a content security policy), xxWasm returns null for good.
const XXH64_WASM = 'AGFzbQEAAAABBwFgAn9/AX8DAgEABAUBcAEBAQUDAQABBgcBfwFBgAgLBw4CBm1lbW9yeQIAAWgAAAqIBgGFBgQBfwF+AX8DfiAAIAFqIQJCxc/ZsvHluuonIQMCQCABQSBJDQAgAkFgaiEEQvnq0NDnyaHk4QAhA0IAIQVC1uuC7ur9ifXgACEGQs/W077Sx6vZQiEHA0ACQCAAIARNDQAgB0IHiSAGQgGJfCAFQgyJfCADQhKJfCAGQs/W077Sx6vZQn5CH4lCh5Wvr5i23puef36FQoeVr6+Ytt6bnn9+QuPcypX8zvL1hX98IAdCz9bTvtLHq9lCfkIfiUKHla+vmLbem55/foVCh5Wvr5i23puef35C49zKlfzO8vWFf3wgBULP1tO+0ser2UJ+Qh+JQoeVr6+Ytt6bnn9+hUKHla+vmLbem55/fkLj3MqV/M7y9YV/fCADQs/W077Sx6vZQn5CH4lCh5Wvr5i23puef36FQoeVr6+Ytt6bnn9+QuPcypX8zvL1hX98IQMMAgsgACkAAELP1tO+0ser2UJ+IAZ8Qh+JQoeVr6+Ytt6bnn9+IQYgAEEYaikAAELP1tO+0ser2UJ+IAN8Qh+JQoeVr6+Ytt6bnn9+IQMgAEEQaikAAELP1tO+0ser2UJ+IAV8Qh+JQoeVr6+Ytt6bnn9+IQUgAEEIaikAAELP1tO+0ser2UJ+IAd8Qh+JQoeVr6+Ytt6bnn9+IQcgAEEgaiEADAALCyADIAGtfCEDAkADQCAAQQhqIgQgAksNASAAKQAAQs/W077Sx6vZQn5CH4lCh5Wvr5i23puef34gA4VCG4lCh5Wvr5i23puef35C49zKlfzO8vWFf3whAyAEIQAMAAsLAkACQCAAQQRqIgQgAk0NACAAIQQMAQsgADUAAEKHla+vmLbem55/fiADhUIXiULP1tO+0ser2UJ+Qvnz3fGZ9pmrFnwhAwsCQANAIAQgAk8NASAEMQAAQsXP2bLx5brqJ34gA4VCC4lCh5Wvr5i23puef34hAyAEQQFqIQQMAAsLIANCIYggA4VCz9bTvtLHq9lCfiIDQh2IIAOFQvnz3fGZ9pmrFn4iA0IgiCADhacL';
let xxState = 0, xxExports = null, xxMem = null;
function xxWasm() {
  if (xxState) return xxExports;
  xxState = 1;
  try {
    const t = new u8(128), a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', s = XXH64_WASM;
    for (let i = 0; i < 64; ++i) t[a.charCodeAt(i)] = i;
    const n = s.length - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0), w = new u8((n * 3) >> 2);
    for (let i = 0, o = 0; i < n; ++i) {
      const v = t[s.charCodeAt(i)], k = i & 3;
      if (k == 1) w[o++] |= v >> 4, w[o] = v << 4;
      else if (k == 2) w[o++] |= v >> 2, w[o] = v << 6;
      else if (k == 3) w[o++] |= v;
      else w[o] = v << 2;
    }
    const X = new WebAssembly.Instance(new WebAssembly.Module(w), {}).exports;
    // export names quoted: a minifier must not rename them
    if ((X['h'](0, 0) >>> 0) != 0x51D8E999) return null;
    xxExports = X, xxMem = new u8(X['memory'].buffer);
  } catch (e) {
    xxExports = null;
  }
  return xxExports;
}

/** Which XXH64 implementation checksums use: 'wasm' or 'js'. */
export function xxh64Backend() {
  return xxWasm() ? 'wasm' : 'js';
}

// --------------------------------------------------------------------- frames

const b4 = (d, b) => (d[b] | (d[b + 1] << 8) | (d[b + 2] << 16) | (d[b + 3] << 24)) >>> 0;

function grow(out, need) {
  const n = new u8(Math.max(need, out.length * 2));
  n.set(out);
  return n;
}

/**
 * Decompresses zstd data: one or more frames, skippable frames ignored.
 * @param {Uint8Array} dat compressed bytes
 * @param {Uint8Array} [buf] where to decompress to; must be large enough
 * @param {boolean} [verify=true] check frame checksums where present
 * @returns {Uint8Array} the decompressed bytes (a view of buf if given)
 */
export function decompress(dat, buf, verify = true) {
  try {
    return decompressFrames(dat, buf, verify);
  } catch (e) {
    // a corrupt input can still index past a buffer
    if (e instanceof RangeError) err();
    throw e;
  }
}

function decompressFrames(dat, buf, verify) {
  const len = dat.length, dv = new DataView(dat.buffer, dat.byteOffset, len);
  let out = buf || null, ov = null, op = 0, bt = 0;
  while (bt < len) {
    if (len - bt < 8) err('unexpected EOF');
    const magic = b4(dat, bt);
    if ((magic >>> 4) == 0x184D2A5) {
      bt += 8 + b4(dat, bt + 4);
      if (bt > len) err('unexpected EOF');
      continue;
    }
    if (magic != 0xFD2FB528) err();
    const fhd = dat[bt + 4];
    bt += 5;
    if (fhd & 8) err();
    const ss = (fhd >> 5) & 1, cc = (fhd >> 2) & 1, dif = fhd & 3, fcf = fhd >> 6;
    let ws = 0;
    if (!ss) {
      const wd = dat[bt++], e = 10 + (wd >> 3);
      if (e > 30) err('window size too large');
      ws = (1 << e) + (1 << (e - 3)) * (wd & 7);
    }
    if (dif) {
      const n = dif == 3 ? 4 : dif;
      let id = 0;
      for (let k = 0; k < n; ++k) id |= dat[bt + k] << (k << 3);
      bt += n;
      if (id) err('dictionaries are not supported');
    }
    let fcs = -1;
    if (fcf == 0) { if (ss) fcs = dat[bt++]; }
    else if (fcf == 1) fcs = (dat[bt] | (dat[bt + 1] << 8)) + 256, bt += 2;
    else if (fcf == 2) fcs = b4(dat, bt), bt += 4;
    else fcs = b4(dat, bt) + b4(dat, bt + 4) * 4294967296, bt += 8;
    if (ss) ws = fcs;
    const bmax = Math.min(ws, 131072);
    fs0 = op, r0 = 1, r1 = 4, r2 = 8, hufOk = false, seqOk = false;
    let fend = -1;
    if (fcs >= 0) {
      fend = op + fcs;
      if (buf) {
        if (fend > out.length) err('output buffer too small');
      } else {
        // The declared size is trusted up to what the remaining input could
        // plausibly expand to: a corrupt frame must not decide a huge
        // allocation. Beyond that the output grows as blocks decode, and the
        // size is still checked at the end of the frame.
        const want = Math.min(fend, op + Math.max(1 << 20, 64 * (len - bt)));
        if (!out) out = new u8(want - op);
        else if (want > out.length) out = grow(out, want);
      }
    } else if (!out) out = new u8(Math.max(bmax, 1 << 16));
    for (;;) {
      if (bt + 3 > len) err('unexpected EOF');
      const h = dat[bt] | (dat[bt + 1] << 8) | (dat[bt + 2] << 16), bs = h >>> 3, type = (h >> 1) & 3;
      bt += 3;
      if (type == 3) err('invalid block type');
      const csz = type == 1 ? 1 : bs;
      if (bt + csz > len) err('unexpected EOF');
      let re = op + bmax;
      if (fend >= 0 && re > fend) re = fend;
      if (re > out.length) {
        if (buf) re = out.length;
        else out = grow(out, re);
      }
      if (type == 2) {
        // blocks are limited to min(window, 128 KiB) (RFC 8878 3.1.1.2.4)
        if (bs > bmax) err();
        if (!ov || ov.buffer !== out.buffer) ov = new DataView(out.buffer, out.byteOffset, out.length);
        op = decodeBlock(dat, dv, bt, bt + bs, out, ov, op, re);
      }
      else {
        if (op + bs > re) err();
        if (type == 0) out.set(dat.subarray(bt, bt + bs), op);
        else out.fill(dat[bt], op, op + bs);
        op += bs;
      }
      bt += csz;
      if (h & 1) break;
    }
    if (fend >= 0 && op != fend) err('content size mismatch');
    if (cc) {
      if (bt + 4 > len) err('unexpected EOF');
      if (verify && xxh64lo(out, fs0, op) != b4(dat, bt)) err('checksum mismatch');
      bt += 4;
    }
  }
  if (!out) return new u8(0);
  return buf ? out.subarray(0, op) : op == out.length ? out : out.slice(0, op);
}
