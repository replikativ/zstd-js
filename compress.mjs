/*! Zstandard compression in plain JavaScript.
 *
 * Ported from zstd-java (https://github.com/replikativ/zstd-java), itself
 * derived from aircompressor's pure-Java Zstandard implementation
 * (https://github.com/airlift/aircompressor). Both are licensed under the
 * Apache License, Version 2.0; see NOTICE. You may obtain a copy of the
 * License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * The output is byte for byte what zstd-java writes for the same input: one
 * frame with its content size and an XXH64 checksum, at zstd-java's one level
 * (the double-fast strategy of zstd's level 3). Java's 64-bit arithmetic is
 * done on 32-bit halves. */

import { xxh64lo } from './zstd.mjs';

const u8 = Uint8Array, i32 = Int32Array;

const MAX_BLOCK_SIZE = 131072;
const MIN_WINDOW_LOG = 10;
const SIZE_OF_BLOCK_HEADER = 3;
const MIN_BLOCK_SIZE = 3;
const MIN_LITERALS_SIZE = 63;
const MAX_HUFFMAN_TABLE_LOG = 11;
const LONG_NUMBER_OF_SEQUENCES = 0x7f00;
const MAX_LL = 35, MAX_ML = 52, MAX_OF = 31, DEFAULT_MAX_OF = 28;
const LL_TABLE_LOG = 9, ML_TABLE_LOG = 9, OF_TABLE_LOG = 8;
const FSE_MIN_TABLE_LOG = 5, FSE_MAX_TABLE_LOG = 12;
const HUF_MIN_TABLE_LOG = 5, HUF_MAX_TABLE_LOG = 12, HUF_MAX_FSE_TABLE_LOG = 6;

const LL_BITS = new u8([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9,
  10, 11, 12, 13, 14, 15, 16]);
const ML_BITS = new u8([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const LL_CODE = new u8([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 17, 17, 18, 18, 19, 19,
  20, 20, 20, 20, 21, 21, 21, 21, 22, 22, 22, 22, 22, 22, 22, 22, 23, 23, 23, 23, 23, 23, 23, 23,
  24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24]);
const ML_CODE = new u8([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
  24, 25, 26, 27, 28, 29, 30, 31, 32, 32, 33, 33, 34, 34, 35, 35, 36, 36, 36, 36, 37, 37, 37, 37,
  38, 38, 38, 38, 38, 38, 38, 38, 39, 39, 39, 39, 39, 39, 39, 39, 40, 40, 40, 40, 40, 40, 40, 40,
  40, 40, 40, 40, 40, 40, 40, 40, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41,
  42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42,
  42, 42, 42, 42, 42, 42, 42, 42]);

const hib = (v) => 31 - Math.clz32(v);

// ------------------------------------------------------------ parameters
// zstd's level-3 rows of its parameter tables, by input size:
// windowLog, chainLog, hashLog, searchLog, searchLength, targetLength (DFAST)
const LEVEL3 = [[20, 16, 17, 1, 5, 1], [18, 16, 16, 1, 4, 1], [17, 15, 16, 2, 5, 1], [14, 14, 14, 2, 4, 1]];

function parameters(n) {
  const row = LEVEL3[n <= 16384 ? 3 : n <= 131072 ? 2 : n <= 262144 ? 1 : 0];
  let windowLog = row[0], chainLog = row[1], hashLog = row[2];
  if (n < 1 << 30) {
    const inputSizeLog = n < 64 ? 6 : hib(n - 1) + 1;
    if (windowLog > inputSizeLog) windowLog = inputSizeLog;
  }
  if (hashLog > windowLog + 1) hashLog = windowLog + 1;
  if (chainLog > windowLog) chainLog -= chainLog - windowLog;
  if (windowLog < MIN_WINDOW_LOG) windowLog = MIN_WINDOW_LOG;
  const windowSize = 1 << windowLog;
  return { windowLog, chainLog, hashLog, searchLength: row[4], windowSize, blockSize: Math.min(MAX_BLOCK_SIZE, windowSize) };
}

/** An upper bound of compress(data).length for data.length == n. */
export function maxCompressedLength(n) {
  let r = n + Math.floor(n / 256);
  if (n < MAX_BLOCK_SIZE) r += (MAX_BLOCK_SIZE - n) >>> 11;
  return r;
}

// zstd-java's limit: lengths are Java ints
const MAX_INPUT = 0x7fffffff;

// ------------------------------------------------------------ bit writer
// Bits are appended low first and written out whole bytes at a time; the
// bytes are those of zstd-java's 64-bit writer. Fields of more than 24 bits
// are split. `close` reports 0 when the stream would not have fit in
// zstd-java's buffer (its last 8 bytes are reserved).

let W = null, wStart = 0, wPos = 0, wSize = 0, wAcc = 0, wN = 0;
// the output and its DataView, set per compress call: the hot loops below keep
// their own 32-bit accumulator and write it four bytes at a time
let OUT = null, OUTV = null;
// the staging buffer frames are compressed into, reused across calls
let STAGE = new u8(0), STAGEV = new DataView(STAGE.buffer);

function bitsOpen(out, start, size) {
  W = out, wStart = start, wPos = start, wSize = size, wAcc = 0, wN = 0;
}

function addBits(v, n) {
  if (n > 24) {
    addBits(v & 0xffff, 16);
    v >>>= 16, n -= 16;
  }
  wAcc |= (v & ((1 << n) - 1)) << wN;
  wN += n;
  while (wN >= 8) {
    W[wPos++] = wAcc;
    wAcc >>>= 8;
    wN -= 8;
  }
}

function bitsClose() {
  addBits(1, 1);
  if (wPos - wStart >= wSize - 8) return 0;
  if (wN > 0) W[wPos++] = wAcc;
  return wPos - wStart;
}

// ------------------------------------------------------------ FSE

class FseTable {
  constructor(maxLog, maxSymbol) {
    this.nextState = new Uint16Array(Math.max(2, 1 << maxLog));
    this.dnb = new i32(maxSymbol + 1);
    this.dfs = new i32(maxSymbol + 1);
    this.log = 0;
  }

  initRle(symbol) {
    this.log = 0;
    this.nextState[0] = 0;
    this.nextState[1] = 0;
    this.dfs[symbol] = 0;
    this.dnb[symbol] = 0;
  }

  init(norm, maxSymbol, tableLog) {
    const size = 1 << tableLog, table = SPREAD, cum = CUMULATIVE;
    let high = size - 1;
    this.log = tableLog;
    cum[0] = 0;
    for (let i = 1; i <= maxSymbol + 1; i++) {
      if (norm[i - 1] == -1) {
        cum[i] = cum[i - 1] + 1;
        table[high--] = i - 1;
      } else cum[i] = cum[i - 1] + norm[i - 1];
    }
    cum[maxSymbol + 1] = size + 1;
    const mask = size - 1, step = (size >>> 1) + (size >>> 3) + 3;
    let pos = 0;
    for (let s = 0; s <= maxSymbol; s++) {
      for (let i = 0; i < norm[s]; i++) {
        table[pos] = s;
        do pos = (pos + step) & mask; while (pos > high);
      }
    }
    if (pos != 0) throw new Error('FSE spread failed');
    for (let i = 0; i < size; i++) this.nextState[cum[table[i]]++] = size + i;
    let total = 0;
    for (let s = 0; s <= maxSymbol; s++) {
      const c = norm[s];
      if (c == 0) this.dnb[s] = ((tableLog + 1) << 16) - size;
      else if (c == -1 || c == 1) {
        this.dnb[s] = (tableLog << 16) - size;
        this.dfs[s] = total - 1;
        total++;
      } else {
        const maxBitsOut = tableLog - hib(c - 1), minStatePlus = c << maxBitsOut;
        this.dnb[s] = (maxBitsOut << 16) - minStatePlus;
        this.dfs[s] = total - c;
        total += c;
      }
    }
  }

  begin(symbol) {
    const outputBits = (this.dnb[symbol] + (1 << 15)) >>> 16;
    const base = ((outputBits << 16) - this.dnb[symbol]) >>> outputBits;
    return this.nextState[base + this.dfs[symbol]];
  }

  encode(state, symbol) {
    const outputBits = (state + this.dnb[symbol]) >>> 16;
    addBits(state, outputBits);
    return this.nextState[(state >>> outputBits) + this.dfs[symbol]];
  }

  finish(state) {
    addBits(state, this.log);
  }
}

const SPREAD = new u8(4096), CUMULATIVE = new i32(258);

function minTableLog(inputSize, maxSymbol) {
  return Math.min(hib(inputSize - 1) + 1, hib(maxSymbol) + 2);
}

function fseOptimalTableLog(maxTableLog, inputSize, maxSymbol) {
  let r = Math.min(maxTableLog, hib(inputSize - 1) - 2);
  r = Math.max(r, minTableLog(inputSize, maxSymbol));
  r = Math.max(r, FSE_MIN_TABLE_LOG);
  return Math.min(r, FSE_MAX_TABLE_LOG);
}

const REST_TO_BEAT = [0, 473195, 504333, 520860, 550000, 700000, 750000, 830000];

// Java computes with step = 2^62 / total in 64 bits. The same integers here:
// with q = floor(2^62 / t) and r = 2^62 mod t, c*q = (c*2^62 - c*r) / t, so
// probability = floor((c*2^L - c*r/2^s) / t) with 0 <= c*r/2^s < 1, and the
// rest-to-beat comparison reduces to one exact in doubles (t < 2^17 here).
function normalizeCounts(norm, tableLog, counts, total, maxSymbol) {
  const s = 62 - tableLog;
  let r = 1;
  for (let i = 0; i < 62; i++) r = (r * 2) % total;
  let still = 1 << tableLog, largest = 0, largestP = 0;
  const lowThreshold = total >>> tableLog;
  for (let sym = 0; sym <= maxSymbol; sym++) {
    const c = counts[sym];
    if (c == total) throw new Error('should have been RLE');
    if (c == 0) { norm[sym] = 0; continue; }
    if (c <= lowThreshold) {
      norm[sym] = -1;
      still--;
    } else {
      const num = c * (1 << tableLog);
      let p = Math.floor(num / total);
      if (num % total == 0 && r != 0) p--;
      if (p < 8) {
        // delta > vstep * REST_TO_BEAT[p], scaled by t / 2^(s - 20)
        const a = c * 2 ** (tableLog + 20) - p * total * 1048576 - REST_TO_BEAT[p] * total;
        if (a > 0 && a * 2 ** (s - 20) > c * r) p++;
      }
      if (p > largestP) largestP = p, largest = sym;
      norm[sym] = p;
      still -= p;
    }
  }
  if (-still >= norm[largest] >>> 1) normalizeCounts2(norm, tableLog, counts, total, maxSymbol);
  else norm[largest] += still;
}

// The rare corner case of normalizeCounts; its 62-bit steps use BigInt (cold).
function normalizeCounts2(norm, tableLog, counts, total, maxSymbol) {
  const UNASSIGNED = -2;
  let distributed = 0;
  const lowThreshold = total >>> tableLog;
  let lowOne = (total * 3) >>> (tableLog + 1);
  for (let i = 0; i <= maxSymbol; i++) {
    if (counts[i] == 0) norm[i] = 0;
    else if (counts[i] <= lowThreshold) norm[i] = -1, distributed++, total -= counts[i];
    else if (counts[i] <= lowOne) norm[i] = 1, distributed++, total -= counts[i];
    else norm[i] = UNASSIGNED;
  }
  const factor = 1 << tableLog;
  let toDistribute = factor - distributed;
  if (Math.trunc(total / toDistribute) > lowOne) {
    lowOne = Math.trunc((total * 3) / (toDistribute * 2));
    for (let i = 0; i <= maxSymbol; i++) {
      if (norm[i] == UNASSIGNED && counts[i] <= lowOne) norm[i] = 1, distributed++, total -= counts[i];
    }
    toDistribute = factor - distributed;
  }
  if (distributed == maxSymbol + 1) {
    let maxValue = 0, maxCount = 0;
    for (let i = 0; i <= maxSymbol; i++) if (counts[i] > maxCount) maxValue = i, maxCount = counts[i];
    norm[maxValue] += toDistribute;
    return;
  }
  if (total == 0) {
    for (let i = 0; toDistribute > 0; i = (i + 1) % (maxSymbol + 1)) if (norm[i] > 0) toDistribute--, norm[i]++;
    return;
  }
  const vStepLog = BigInt(62 - tableLog), mid = (1n << (vStepLog - 1n)) - 1n;
  const rStep = (((1n << vStepLog) * BigInt(toDistribute)) + mid) / BigInt(total);
  let tmpTotal = mid;
  for (let i = 0; i <= maxSymbol; i++) {
    if (norm[i] == UNASSIGNED) {
      const end = tmpTotal + BigInt(counts[i]) * rStep;
      const weight = Number(end >> vStepLog) - Number(tmpTotal >> vStepLog);
      if (weight < 1) throw new Error('normalization failed');
      norm[i] = weight;
      tmpTotal = end;
    }
  }
}

// Writes the FSE table description at out[o]; returns its length.
// A block's sequences do not fit its output: the block is stored raw
// (zstd-java's IllegalArgumentException, libzstd's dstSize_tooSmall).
class OutputTooSmall extends Error {}

function writeNormalizedCounts(out, o, limit, norm, maxSymbol, tableLog) {
  const start = o, size = 1 << tableLog;
  let bitCount = 4, bitStream = tableLog - FSE_MIN_TABLE_LOG, remaining = size + 1, threshold = size;
  let tableBitCount = tableLog + 1, symbol = 0, previousIs0 = false;
  const flush16 = () => {
    if (o + 2 > limit) throw new OutputTooSmall();
    out[o] = bitStream, out[o + 1] = bitStream >>> 8;
    o += 2;
    bitStream >>>= 16;
  };
  while (remaining > 1) {
    if (previousIs0) {
      let st = symbol;
      while (norm[symbol] == 0) symbol++;
      while (symbol >= st + 24) {
        st += 24;
        bitStream |= 0xffff << bitCount;
        flush16();
      }
      while (symbol >= st + 3) {
        st += 3;
        bitStream |= 3 << bitCount;
        bitCount += 2;
      }
      bitStream |= (symbol - st) << bitCount;
      bitCount += 2;
      if (bitCount > 16) {
        flush16();
        bitCount -= 16;
      }
    }
    let count = norm[symbol++];
    const max = 2 * threshold - 1 - remaining;
    remaining -= count < 0 ? -count : count;
    count++;
    if (count >= threshold) count += max;
    bitStream |= count << bitCount;
    bitCount += tableBitCount;
    bitCount -= count < max ? 1 : 0;
    previousIs0 = count == 1;
    if (remaining < 1) throw new Error('FSE description failed');
    while (remaining < threshold) tableBitCount--, threshold >>= 1;
    if (bitCount > 16) {
      flush16();
      bitCount -= 16;
    }
  }
  if (o + 2 > limit) throw new OutputTooSmall();
  out[o] = bitStream, out[o + 1] = bitStream >>> 8;
  o += (bitCount + 7) >> 3;
  return o - start;
}

// FSE-compresses in[0, n) to out[o, o + size); 0 when it does not pay.
function fseCompress(out, o, size, input, n, table) {
  if (n <= 2) return 0;
  bitsOpen(out, o, size);
  let p = n, s1, s2;
  if (n & 1) {
    s1 = table.begin(input[--p]);
    s2 = table.begin(input[--p]);
    s1 = table.encode(s1, input[--p]);
  } else {
    s2 = table.begin(input[--p]);
    s1 = table.begin(input[--p]);
  }
  if ((n - 2) & 2) {
    s2 = table.encode(s2, input[--p]);
    s1 = table.encode(s1, input[--p]);
  }
  while (p > 0) {
    s2 = table.encode(s2, input[--p]);
    s1 = table.encode(s1, input[--p]);
    s2 = table.encode(s2, input[--p]);
    s1 = table.encode(s1, input[--p]);
  }
  table.finish(s2);
  table.finish(s1);
  return bitsClose();
}

// ------------------------------------------------------------ histogram

function histogram(input, n, counts) {
  counts.fill(0);
  for (let i = 0; i < n; i++) counts[input[i]]++;
}

function findMaxSymbol(counts, max) {
  while (counts[max] == 0) max--;
  return max;
}

function findLargestCount(counts, maxSymbol) {
  let m = 0;
  for (let i = 0; i <= maxSymbol; i++) if (counts[i] > m) m = counts[i];
  return m;
}

// ------------------------------------------------------------ Huffman

const NODES = 511, NO_SYMBOL = 0xf0f0f0f0 | 0;
const nodeCount = new i32(NODES), nodeParent = new Int16Array(NODES), nodeSymbol = new i32(NODES);
const nodeBits = new u8(NODES), bucketStart = new i32(34), bucketNext = new i32(34);
const entriesPerRank = new Int16Array(HUF_MAX_TABLE_LOG + 1), valuesPerRank = new Int16Array(HUF_MAX_TABLE_LOG + 1);
const rankLast = new i32(HUF_MAX_TABLE_LOG + 2);
const weights = new u8(256), weightCounts = new i32(HUF_MAX_TABLE_LOG + 1), weightNorm = new Int16Array(HUF_MAX_TABLE_LOG + 1);
const weightFse = new FseTable(HUF_MAX_FSE_TABLE_LOG, HUF_MAX_TABLE_LOG);

class HuffmanTable {
  constructor() {
    this.values = new Uint16Array(256);
    this.bits = new u8(256);
    this.maxSymbol = 0;
    this.maxBits = 0;
  }

  init(counts, maxSymbol, maxBits) {
    entriesPerRank.fill(0);
    valuesPerRank.fill(0);
    nodeCount.fill(0), nodeParent.fill(0), nodeSymbol.fill(0), nodeBits.fill(0);
    const lastNonZero = buildTree(counts, maxSymbol);
    maxBits = setMaxHeight(lastNonZero, maxBits);
    if (maxBits > HUF_MAX_TABLE_LOG) throw new Error('Huffman table too large');
    for (let node = 0; node <= maxSymbol; node++) this.bits[nodeSymbol[node]] = nodeBits[node];
    for (let n = 0; n <= lastNonZero; n++) entriesPerRank[nodeBits[n]]++;
    let startingValue = 0;
    for (let rank = maxBits; rank > 0; rank--) {
      valuesPerRank[rank] = startingValue;
      startingValue = (startingValue + entriesPerRank[rank]) >>> 1;
    }
    for (let n = 0; n <= maxSymbol; n++) this.values[n] = valuesPerRank[this.bits[n]]++;
    this.maxSymbol = maxSymbol;
    this.maxBits = maxBits;
  }

  // Writes the table description; returns its length.
  write(out, o, size) {
    const maxBits = this.maxBits, maxSymbol = this.maxSymbol;
    for (let s = 0; s < maxSymbol; s++) {
      const b = this.bits[s];
      weights[s] = b == 0 ? 0 : maxBits + 1 - b;
    }
    let wsize = compressWeights(out, o + 1, size - 1, weights, maxSymbol);
    if (maxSymbol > 127 && wsize > 127) throw new Error('Huffman weights too large');
    if (wsize != 0 && wsize != 1 && wsize < maxSymbol >> 1) {
      out[o] = wsize;
      return wsize + 1;
    }
    const entries = maxSymbol;
    // the header byte 127 + entries holds at most 128 (libzstd refuses too);
    // the caller stores the literals raw (zstd-java 0.1.15)
    if (entries > 128) return 0;
    out[o] = 127 + entries;
    let p = o + 1;
    weights[maxSymbol] = 0;
    for (let i = 0; i < entries; i += 2) out[p++] = (weights[i] << 4) + weights[i + 1];
    return p - o;
  }

  isValid(counts, maxSymbol) {
    if (maxSymbol > this.maxSymbol) return false;
    for (let s = 0; s <= maxSymbol; ++s) if (counts[s] != 0 && this.bits[s] == 0) return false;
    return true;
  }

  estimateCompressedSize(counts, maxSymbol) {
    let n = 0;
    for (let s = 0, m = Math.min(maxSymbol, this.maxSymbol); s <= m; s++) n += this.bits[s] * counts[s];
    return n >>> 3;
  }
}

function buildTree(counts, maxSymbol) {
  // leaves by descending count, ties by symbol; symbol 0 sorted like the rest
  // (zstd-java 0.1.15; aircompressor kept it first whatever its count)
  bucketStart.fill(0);
  for (let s = 0; s <= maxSymbol; s++) bucketStart[32 - Math.clz32(counts[s])]++;
  let position = 0;
  for (let b = 33; b >= 0; b--) {
    const size = bucketStart[b];
    bucketStart[b] = position;
    position += size;
  }
  bucketNext.set(bucketStart);
  for (let s = 0; s <= maxSymbol; s++) {
    const c = counts[s], at = bucketNext[32 - Math.clz32(c)]++;
    nodeCount[at] = c;
    nodeSymbol[at] = s;
  }
  for (let b = 33; b >= 0; b--) {
    const start = bucketStart[b], end = bucketNext[b];
    for (let i = start + 1; i < end; i++) {
      const c = nodeCount[i], s = nodeSymbol[i];
      let j = i;
      while (j > start && c > nodeCount[j - 1]) {
        nodeCount[j] = nodeCount[j - 1];
        nodeSymbol[j] = nodeSymbol[j - 1];
        j--;
      }
      nodeCount[j] = c;
      nodeSymbol[j] = s;
    }
  }
  let lastNonZero = maxSymbol;
  while (nodeCount[lastNonZero] == 0) lastNonZero--;
  const nonLeafStart = 256;
  let current = nonLeafStart, currentLeaf = lastNonZero, currentNonLeaf = current;
  nodeCount[current] = nodeCount[currentLeaf] + nodeCount[currentLeaf - 1];
  nodeParent[currentLeaf] = current;
  nodeParent[currentLeaf - 1] = current;
  current++;
  currentLeaf -= 2;
  const root = 256 + lastNonZero - 1;
  for (let n = current; n <= root; n++) nodeCount[n] = 1 << 30;
  while (current <= root) {
    let c1, c2;
    if (currentLeaf >= 0 && nodeCount[currentLeaf] < nodeCount[currentNonLeaf]) c1 = currentLeaf--;
    else c1 = currentNonLeaf++;
    if (currentLeaf >= 0 && nodeCount[currentLeaf] < nodeCount[currentNonLeaf]) c2 = currentLeaf--;
    else c2 = currentNonLeaf++;
    nodeCount[current] = nodeCount[c1] + nodeCount[c2];
    nodeParent[c1] = current;
    nodeParent[c2] = current;
    current++;
  }
  nodeBits[root] = 0;
  for (let n = root - 1; n >= nonLeafStart; n--) nodeBits[n] = nodeBits[nodeParent[n]] + 1;
  for (let n = 0; n <= lastNonZero; n++) nodeBits[n] = nodeBits[nodeParent[n]] + 1;
  return lastNonZero;
}

function setMaxHeight(lastNonZero, maxBits) {
  const largestBits = nodeBits[lastNonZero];
  if (largestBits <= maxBits) return largestBits;
  let totalCost = 0;
  const baseCost = 1 << (largestBits - maxBits);
  let n = lastNonZero;
  while (nodeBits[n] > maxBits) {
    totalCost += baseCost - (1 << (largestBits - nodeBits[n]));
    nodeBits[n] = maxBits;
    n--;
  }
  while (nodeBits[n] == maxBits) n--;
  totalCost >>>= largestBits - maxBits;
  rankLast.fill(NO_SYMBOL);
  let currentNbBits = maxBits;
  for (let pos = n; pos >= 0; pos--) {
    if (nodeBits[pos] >= currentNbBits) continue;
    currentNbBits = nodeBits[pos];
    rankLast[maxBits - currentNbBits] = pos;
  }
  while (totalCost > 0) {
    let k = hib(totalCost) + 1;
    for (; k > 1; k--) {
      const high = rankLast[k], low = rankLast[k - 1];
      if (high == NO_SYMBOL) continue;
      if (low == NO_SYMBOL) break;
      if (nodeCount[high] <= 2 * nodeCount[low]) break;
    }
    while (k <= HUF_MAX_TABLE_LOG && rankLast[k] == NO_SYMBOL) k++;
    totalCost -= 1 << (k - 1);
    if (rankLast[k - 1] == NO_SYMBOL) rankLast[k - 1] = rankLast[k];
    nodeBits[rankLast[k]]++;
    if (rankLast[k] == 0) rankLast[k] = NO_SYMBOL;
    else {
      rankLast[k]--;
      if (nodeBits[rankLast[k]] != maxBits - k) rankLast[k] = NO_SYMBOL;
    }
  }
  while (totalCost < 0) {
    if (rankLast[1] == NO_SYMBOL) {
      while (nodeBits[n] == maxBits) n--;
      nodeBits[n + 1]--;
      rankLast[1] = n + 1;
      totalCost++;
      continue;
    }
    nodeBits[rankLast[1] + 1]--;
    rankLast[1]++;
    totalCost++;
  }
  return maxBits;
}

function compressWeights(out, o, size, input, n) {
  if (n <= 1) return 0;
  histogram(input, n, weightCounts);
  const maxSymbol = findMaxSymbol(weightCounts, HUF_MAX_TABLE_LOG);
  const maxCount = findLargestCount(weightCounts, maxSymbol);
  if (maxCount == n) return 1;
  if (maxCount == 1) return 0;
  const tableLog = fseOptimalTableLog(HUF_MAX_FSE_TABLE_LOG, n, maxSymbol);
  normalizeCounts(weightNorm, tableLog, weightCounts, n, maxSymbol);
  const header = writeNormalizedCounts(out, o, o + size, weightNorm, maxSymbol, tableLog);
  weightFse.init(weightNorm, maxSymbol, tableLog);
  const written = fseCompress(out, o + header, size - header, input, n, weightFse);
  return written == 0 ? 0 : header + written;
}

function hufOptimalBits(maxBits, inputSize, maxSymbol) {
  let r = Math.min(maxBits, hib(inputSize - 1) - 1);
  r = Math.max(r, minTableLog(inputSize, maxSymbol));
  r = Math.max(r, HUF_MIN_TABLE_LOG);
  return Math.min(r, HUF_MAX_TABLE_LOG);
}

// Huffman-codes input[p, p + n) as one stream at out[o, o + size); 0 if it
// does not fit. Symbols are written from the last to the first.
function hufStream(out, o, size, input, p, n, table) {
  if (size < 8) return 0;
  const values = table.values, bits = table.bits, dv = OUTV, lim = o + size - 8;
  let pos = o, acc = 0, nb = 0;
  for (let i = p + n - 1; i >= p; i--) {
    const sym = input[i], v = values[sym], k = bits[sym];
    if (nb + k < 32) acc |= v << nb, nb += k;
    else {
      // past the limit the stream has failed (closeStream reports 0): stop writing
      if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true);
      pos += 4;
      acc = v >>> (32 - nb);
      nb += k - 32;
    }
  }
  return closeStream(dv, o, size, pos, acc, nb);
}

// Appends the end mark and the last bytes; 0 when zstd-java's writer would
// have reached its limit (it keeps the last 8 bytes of its buffer free). The
// loops write 4 bytes only at positions up to that limit, so they stay in the
// buffer; a stream past it is discarded.
function closeStream(dv, o, size, pos, acc, nb) {
  if (nb + 1 < 32) acc |= 1 << nb, nb += 1;
  else {
    if (pos <= o + size - 8) dv.setInt32(pos, acc | (1 << nb), true);
    pos += 4;
    acc = 0, nb = 0;
  }
  if (pos + (nb >> 3) - o >= size - 8) return 0;
  for (; nb > 0; nb -= 8) OUT[pos++] = acc, acc >>>= 8;
  return pos - o;
}

function huf4Streams(out, o, size, input, n, table) {
  const seg = (n + 3) >> 2, limit = o + size;
  if (size < 6 + 1 + 1 + 1 + 8) return 0;
  if (n <= 6 + 1 + 1 + 1) return 0;
  let p = o + 6, ip = 0;
  for (let i = 0; i < 3; i++) {
    const c = hufStream(out, p, limit - p, input, ip, seg, table);
    if (c == 0) return 0;
    out[o + 2 * i] = c, out[o + 2 * i + 1] = c >>> 8;
    p += c, ip += seg;
  }
  const c = hufStream(out, p, limit - p, input, ip, n - ip, table);
  if (c == 0) return 0;
  return p + c - o;
}

// ------------------------------------------------------------ frame state

class Context {
  constructor(p) {
    this.p = p;
    this.longTable = new i32(1 << p.hashLog);
    this.shortTable = new i32(1 << p.chainLog);
    const maxSequences = p.blockSize >> 2;
    this.literals = new u8(p.blockSize + 8);
    this.offsets = new i32(maxSequences);
    this.litLengths = new i32(maxSequences);
    this.matchLengths = new i32(maxSequences);
    this.llCodes = new u8(maxSequences);
    this.mlCodes = new u8(maxSequences);
    this.ofCodes = new u8(maxSequences);
    this.llTable = new FseTable(LL_TABLE_LOG, MAX_LL);
    this.ofTable = new FseTable(OF_TABLE_LOG, MAX_OF);
    this.mlTable = new FseTable(ML_TABLE_LOG, MAX_ML);
    this.seqCounts = new i32(MAX_ML + 1);
    this.seqNorm = new Int16Array(MAX_ML + 1);
    this.litCounts = new i32(256);
    this.huf = [new HuffmanTable(), new HuffmanTable()];
    this.epoch = 0, this.lastLength = 0;
  }

  // Positions are stored plus `epoch`, which each frame advances past the
  // last one's, so entries left from earlier frames read as negative
  // positions -- as empty as zstd-java's zeroed tables, since every lookup
  // requires a position above the window base (>= 0). Tables are zeroed only
  // when the epoch would overflow.
  reset(n) {
    if (this.epoch + this.lastLength + n + 2 > 0x3fffffff) {
      this.longTable.fill(0);
      this.shortTable.fill(0);
      this.epoch = 0;
    } else this.epoch += this.lastLength + 1;
    this.lastLength = n;
    this.windowBase = 0;
    this.rep0 = 1, this.rep1 = 4, this.tmpRep0 = 0, this.tmpRep1 = 0;
    // previous/temporary Huffman tables and the candidates a commit adopts
    this.hufPrev = this.huf[0], this.hufTemp = this.huf[1];
    this.hufPrev.maxSymbol = 0, this.hufPrev.maxBits = 0, this.hufPrev.bits.fill(0);
    this.hufTemp.maxSymbol = 0, this.hufTemp.maxBits = 0, this.hufTemp.bits.fill(0);
    this.prevCandidate = this.hufPrev, this.tempCandidate = this.hufTemp;
    this.litLength = 0, this.seqCount = 0, this.longField = 0, this.longPos = 0;
  }

  commit() {
    this.rep0 = this.tmpRep0, this.rep1 = this.tmpRep1;
    this.hufTemp = this.tempCandidate, this.hufPrev = this.prevCandidate;
  }
}

const contexts = new Map();

function context(p, n) {
  const key = p.windowLog * 1024 + p.chainLog * 32 + p.hashLog;
  let c = contexts.get(key);
  if (!c) contexts.set(key, c = new Context(p));
  c.p = p;
  c.reset(n);
  return c;
}

const DEFAULT_LL = new FseTable(6, MAX_LL), DEFAULT_ML = new FseTable(6, MAX_ML), DEFAULT_OF = new FseTable(5, DEFAULT_MAX_OF);
DEFAULT_LL.init([4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
  -1, -1, -1, -1], MAX_LL, 6);
DEFAULT_ML.init([1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1], MAX_ML, 6);
DEFAULT_OF.init([1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1],
  DEFAULT_MAX_OF, 5);

// ------------------------------------------------------------ match finder
// zstd's double-fast block compressor: a long (8-byte) and a short (4- or
// 5-byte) hash table, repeat-offset checks, matches extended backwards.
// Positions are indices into the input; 0 in a table means empty (as in
// zstd-java, whose base address is the input start).

// high 32 bits of the unsigned product a * b of two 32-bit values
function mulhi(a, b0, b1) {
  const a0 = a & 0xffff, a1 = a >>> 16;
  const p01 = Math.imul(a0, b1), p10 = Math.imul(a1, b0);
  const mid = (Math.imul(a0, b0) >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  return (Math.imul(a1, b1) + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0;
}

// the 64-bit primes of zstd's hashes, as halves
const P8H = 0xcf1bbcdc | 0, P8L = 0xb7a56463 | 0, P8L0 = P8L & 0xffff, P8L1 = P8L >>> 16;
const P5H = 0xcf, P5L = 0x1bbcdcbb, P5L0 = P5L & 0xffff, P5L1 = P5L >>> 16;
const P4 = 0x9e3779b1 | 0;

// hash8(v) = (v * P8) >>> (64 - bits), hash5(v) = ((v << 24) * P5) >>> (64 - bits),
// hash4(v) = (v * P4) >>> (32 - bits): the top bits of the low product.
function h8(lo, hi, bits) {
  return ((mulhi(lo, P8L0, P8L1) + Math.imul(lo, P8H) + Math.imul(hi, P8L)) >>> 0) >>> (32 - bits);
}

function hShort(lo, hi, bits, len) {
  if (len != 5) return Math.imul(lo, P4) >>> (32 - bits);
  const xl = lo << 24, xh = (lo >>> 8) | (hi << 24);
  return ((mulhi(xl, P5L0, P5L1) + Math.imul(xl, P5H) + Math.imul(xh, P5L)) >>> 0) >>> (32 - bits);
}

// length of the common prefix of src[a..] and src[b..], at most limit - a
function count(dv, src, a, limit, b) {
  const remaining = limit - a;
  let n = 0;
  while (n < remaining - 3) {
    const d = dv.getInt32(b + n, true) ^ dv.getInt32(a + n, true);
    if (d != 0) return n + ((31 - Math.clz32(d & -d)) >> 3);
    n += 4;
  }
  while (n < remaining && src[b + n] == src[a + n]) n++;
  return n;
}

function storeSequence(c, src, anchor, litLength, offsetCode, mlBase) {
  const lits = c.literals, at = c.litLength;
  if (litLength < 32) for (let i = 0; i < litLength; i++) lits[at + i] = src[anchor + i];
  else lits.set(src.subarray(anchor, anchor + litLength), at);
  c.litLength = at + litLength;
  const k = c.seqCount;
  if (litLength > 65535) c.longField = 1, c.longPos = k;
  c.litLengths[k] = litLength;
  c.offsets[k] = offsetCode + 1;
  if (mlBase > 65535) c.longField = 2, c.longPos = k;
  c.matchLengths[k] = mlBase;
  c.seqCount = k + 1;
}

// Finds the sequences of block src[start, start + size); returns the size of
// its trailing literals.
function doubleFast(c, src, dv, start, size) {
  const p = c.p, sl = Math.max(p.searchLength, 4);
  const windowBase = c.windowBase, E = c.epoch;
  const longTable = c.longTable, longBits = p.hashLog, shortTable = c.shortTable, shortBits = p.chainLog;
  const end = start + size, limit = end - 8;
  let ip = start, anchor = start, offset1 = c.rep0, offset2 = c.rep1, saved = 0;
  if (ip - windowBase == 0) ip++;
  const maxRep = ip - windowBase;
  if (offset2 > maxRep) saved = offset2, offset2 = 0;
  if (offset1 > maxRep) saved = offset1, offset1 = 0;
  while (ip < limit) {
    const lo = dv.getInt32(ip, true), hi = dv.getInt32(ip + 4, true);
    const sh = hShort(lo, hi, shortBits, sl);
    let shortMatch = shortTable[sh] - E;
    const lh = h8(lo, hi, longBits);
    let longMatch = longTable[lh] - E;
    const current = ip;
    longTable[lh] = current + E;
    shortTable[sh] = current + E;
    let ml, offset;
    if (offset1 > 0 && dv.getInt32(ip + 1 - offset1, true) == dv.getInt32(ip + 1, true)) {
      ml = count(dv, src, ip + 5, end, ip + 5 - offset1) + 4;
      ip++;
      storeSequence(c, src, anchor, ip - anchor, 0, ml - 3);
    } else {
      if (longMatch > windowBase && dv.getInt32(longMatch, true) == lo && dv.getInt32(longMatch + 4, true) == hi) {
        ml = count(dv, src, ip + 8, end, longMatch + 8) + 8;
        offset = ip - longMatch;
        while (ip > anchor && longMatch > windowBase && src[ip - 1] == src[longMatch - 1]) ip--, longMatch--, ml++;
      } else if (shortMatch > windowBase && dv.getInt32(shortMatch, true) == lo) {
        const nh = h8(dv.getInt32(ip + 1, true), dv.getInt32(ip + 5, true), longBits);
        let nextMatch = longTable[nh] - E;
        longTable[nh] = current + 1 + E;
        if (nextMatch > windowBase && dv.getInt32(nextMatch, true) == dv.getInt32(ip + 1, true) &&
            dv.getInt32(nextMatch + 4, true) == dv.getInt32(ip + 5, true)) {
          ml = count(dv, src, ip + 9, end, nextMatch + 8) + 8;
          ip++;
          offset = ip - nextMatch;
          while (ip > anchor && nextMatch > windowBase && src[ip - 1] == src[nextMatch - 1]) ip--, nextMatch--, ml++;
        } else {
          ml = count(dv, src, ip + 4, end, shortMatch + 4) + 4;
          offset = ip - shortMatch;
          while (ip > anchor && shortMatch > windowBase && src[ip - 1] == src[shortMatch - 1]) ip--, shortMatch--, ml++;
        }
      } else {
        ip += ((ip - anchor) >> 8) + 1;
        continue;
      }
      offset2 = offset1;
      offset1 = offset;
      storeSequence(c, src, anchor, ip - anchor, offset + 2, ml - 3);
    }
    ip += ml;
    anchor = ip;
    if (ip <= limit) {
      let a = dv.getInt32(current + 2, true), b = dv.getInt32(current + 6, true);
      longTable[h8(a, b, longBits)] = current + 2 + E;
      shortTable[hShort(a, b, shortBits, sl)] = current + 2 + E;
      a = dv.getInt32(ip - 2, true), b = dv.getInt32(ip + 2, true);
      longTable[h8(a, b, longBits)] = ip - 2 + E;
      shortTable[hShort(a, b, shortBits, sl)] = ip - 2 + E;
      while (ip <= limit && offset2 > 0 && dv.getInt32(ip, true) == dv.getInt32(ip - offset2, true)) {
        const rl = count(dv, src, ip + 4, end, ip + 4 - offset2) + 4;
        const t = offset2;
        offset2 = offset1;
        offset1 = t;
        const a = dv.getInt32(ip, true), b = dv.getInt32(ip + 4, true);
        shortTable[hShort(a, b, shortBits, sl)] = ip + E;
        longTable[h8(a, b, longBits)] = ip + E;
        storeSequence(c, src, anchor, 0, 0, rl - 3);
        ip += rl;
        anchor = ip;
      }
    }
  }
  c.tmpRep0 = offset1 != 0 ? offset1 : saved;
  c.tmpRep1 = offset2 != 0 ? offset2 : saved;
  return end - anchor;
}

// ------------------------------------------------------------ blocks

function minimumGain(n) {
  return (n >>> 6) + 2;
}

function rawLiterals(out, o, lits, n) {
  let h = 1;
  if (n >= 32) h++;
  if (n >= 4096) h++;
  if (h == 1) out[o] = n << 3;
  else if (h == 2) {
    const v = (1 << 2) | (n << 4);
    out[o] = v, out[o + 1] = v >>> 8;
  } else {
    const v = (3 << 2) | (n << 4);
    out[o] = v, out[o + 1] = v >>> 8, out[o + 2] = v >>> 16;
  }
  out.set(lits.subarray(0, n), o + h);
  return h + n;
}

function rleLiterals(out, o, lits, n) {
  const h = 1 + (n > 31 ? 1 : 0) + (n > 4095 ? 1 : 0);
  if (h == 1) out[o] = 1 | (n << 3);
  else if (h == 2) {
    const v = 1 | (1 << 2) | (n << 4);
    out[o] = v, out[o + 1] = v >>> 8;
  } else {
    const v = 1 | (3 << 2) | (n << 4);
    out[o] = v, out[o + 1] = v >>> 8, out[o + 2] = v >>> 16;
  }
  out[o + h] = lits[0];
  return h + 1;
}

function encodeLiterals(c, out, o, size) {
  const lits = c.literals, n = c.litLength;
  if (n <= MIN_LITERALS_SIZE) return rawLiterals(out, o, lits, n);
  const h = 3 + (n >= 1024 ? 1 : 0) + (n >= 16384 ? 1 : 0);
  const counts = c.litCounts;
  histogram(lits, n, counts);
  const maxSymbol = findMaxSymbol(counts, 255), largest = findLargestCount(counts, maxSymbol);
  if (largest == n) return rleLiterals(out, o, lits, n);
  if (largest <= (n >>> 7) + 4) return rawLiterals(out, o, lits, n);
  const previous = c.hufPrev;
  let table, tableSize, reuse;
  const canReuse = previous.isValid(counts, maxSymbol);
  if (n <= 1024 && canReuse) table = previous, reuse = true, tableSize = 0;
  else {
    // borrow the temporary table
    const fresh = c.hufTemp;
    c.prevCandidate = c.hufTemp, c.tempCandidate = c.hufPrev;
    fresh.init(counts, maxSymbol, hufOptimalBits(MAX_HUFFMAN_TABLE_LOG, n, maxSymbol));
    tableSize = fresh.write(out, o + h, size - h);
    if (tableSize == 0) {
      c.prevCandidate = c.hufPrev, c.tempCandidate = c.hufTemp;
      return rawLiterals(out, o, lits, n);
    }
    if (canReuse && previous.estimateCompressedSize(counts, maxSymbol) <= tableSize + fresh.estimateCompressedSize(counts, maxSymbol)) {
      table = previous, reuse = true, tableSize = 0;
      c.prevCandidate = c.hufPrev, c.tempCandidate = c.hufTemp;
    } else table = fresh, reuse = false;
  }
  const single = n < 256;
  const at = o + h + tableSize, room = size - h - tableSize;
  const streams = single ? hufStream(out, at, room, lits, 0, n, table) : huf4Streams(out, at, room, lits, n, table);
  const total = tableSize + streams;
  if (streams == 0 || total >= n - minimumGain(n)) {
    c.prevCandidate = c.hufPrev, c.tempCandidate = c.hufTemp;
    return rawLiterals(out, o, lits, n);
  }
  const type = reuse ? 3 : 2;
  if (h == 3) {
    const v = type | ((single ? 0 : 1) << 2) | (n << 4) | (total << 14);
    out[o] = v, out[o + 1] = v >>> 8, out[o + 2] = v >>> 16;
  } else if (h == 4) {
    const v = type | (2 << 2) | (n << 4) | (total << 18);
    out[o] = v, out[o + 1] = v >>> 8, out[o + 2] = v >>> 16, out[o + 3] = v >>> 24;
  } else {
    const v = type | (3 << 2) | (n << 4) | (total << 22);
    out[o] = v, out[o + 1] = v >>> 8, out[o + 2] = v >>> 16, out[o + 3] = v >>> 24, out[o + 4] = total >>> 10;
  }
  return h + total;
}

function selectEncodingType(largest, n, defaultLog, defaultAllowed) {
  if (largest == n) return defaultAllowed && n <= 2 ? 0 : 1;
  if (defaultAllowed) {
    const minSequences = ((1 << defaultLog) * 9) >> 3;
    if (n < minSequences || largest < n >> (defaultLog - 1)) return 0;
  }
  return 2;
}

function buildTable(c, table, out, o, limit, n, maxLog, codes, maxSymbol) {
  const counts = c.seqCounts;
  const tableLog = fseOptimalTableLog(maxLog, n, maxSymbol);
  if (counts[codes[n - 1]] > 1) counts[codes[n - 1]]--, n--;
  normalizeCounts(c.seqNorm, tableLog, counts, n, maxSymbol);
  table.init(c.seqNorm, maxSymbol, tableLog);
  return writeNormalizedCounts(out, o, limit, c.seqNorm, maxSymbol, tableLog);
}

// One of the three code streams: its mode byte value, written description, table.
function codeTable(c, out, o, limit, codes, n, maxSymbolAllowed, defaultLog, defaultOk, work, def, maxLog) {
  const counts = c.seqCounts;
  histogram(codes, n, counts);
  const maxSymbol = findMaxSymbol(counts, maxSymbolAllowed), largest = findLargestCount(counts, maxSymbol);
  const type = selectEncodingType(largest, n, defaultLog, defaultOk(maxSymbol));
  if (type == 1) {
    out[o] = codes[0];
    work.initRle(maxSymbol);
    return [type, 1, work];
  }
  if (type == 0) return [type, 0, def];
  return [type, buildTable(c, work, out, o, limit, n, maxLog, codes, maxSymbol), work];
}

const always = () => true;
const ofDefaultOk = (m) => m < DEFAULT_MAX_OF;

function compressSequences(c, out, o, size) {
  const n = c.seqCount, start = o, limit = o + size;
  // sequence count and mode byte must fit (zstd-java's first check)
  if (size <= 3 + 1) throw new OutputTooSmall();
  if (n < 0x7f) out[o++] = n;
  else if (n < LONG_NUMBER_OF_SEQUENCES) out[o] = (n >>> 8) | 0x80, out[o + 1] = n, o += 2;
  else {
    const v = n - LONG_NUMBER_OF_SEQUENCES;
    out[o] = 0xff, out[o + 1] = v, out[o + 2] = v >>> 8, o += 3;
  }
  if (n == 0) return o - start;
  const header = o++;
  let r = codeTable(c, out, o, limit, c.llCodes, n, MAX_LL, 6, always, c.llTable, DEFAULT_LL, LL_TABLE_LOG);
  const llType = r[0], ll = r[2];
  o += r[1];
  r = codeTable(c, out, o, limit, c.ofCodes, n, MAX_OF, 5, ofDefaultOk, c.ofTable, DEFAULT_OF, OF_TABLE_LOG);
  const ofType = r[0], of = r[2];
  o += r[1];
  r = codeTable(c, out, o, limit, c.mlCodes, n, MAX_ML, 6, always, c.mlTable, DEFAULT_ML, ML_TABLE_LOG);
  const mlType = r[0], ml = r[2];
  o += r[1];
  out[header] = (llType << 6) | (ofType << 4) | (mlType << 2);
  const written = encodeSequences(c, out, o, start + size - o, ml, of, ll);
  return o + written - start;
}

function encodeSequences(c, out, o, size, mlT, ofT, llT) {
  const mlc = c.mlCodes, ofc = c.ofCodes, llc = c.llCodes;
  const lls = c.litLengths, mls = c.matchLengths, ofs = c.offsets, n = c.seqCount, dv = OUTV, lim = o + size - 8;
  const mlNext = mlT.nextState, mlDnb = mlT.dnb, mlDfs = mlT.dfs;
  const ofNext = ofT.nextState, ofDnb = ofT.dnb, ofDfs = ofT.dfs;
  const llNext = llT.nextState, llDnb = llT.dnb, llDfs = llT.dfs;
  let pos = o, acc = 0, nb = 0, v, k;
  // put(v, k): append the low k bits of v (k <= 31)
  let mlS = mlT.begin(mlc[n - 1]), ofS = ofT.begin(ofc[n - 1]), llS = llT.begin(llc[n - 1]);
  for (let i = n - 1; i >= 0; i--) {
    const lc = llc[i], oc = ofc[i], mc = mlc[i];
    if (i < n - 1) {
      // the three state transitions: offset, match length, literal length
      k = (ofS + ofDnb[oc]) >>> 16, v = ofS & ((1 << k) - 1), ofS = ofNext[(ofS >>> k) + ofDfs[oc]];
      if (nb + k < 32) acc |= v << nb, nb += k;
      else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
      k = (mlS + mlDnb[mc]) >>> 16, v = mlS & ((1 << k) - 1), mlS = mlNext[(mlS >>> k) + mlDfs[mc]];
      if (nb + k < 32) acc |= v << nb, nb += k;
      else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
      k = (llS + llDnb[lc]) >>> 16, v = llS & ((1 << k) - 1), llS = llNext[(llS >>> k) + llDfs[lc]];
      if (nb + k < 32) acc |= v << nb, nb += k;
      else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
    }
    k = LL_BITS[lc], v = lls[i] & ((1 << k) - 1);
    if (nb + k < 32) acc |= v << nb, nb += k;
    else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
    k = ML_BITS[mc], v = mls[i] & ((1 << k) - 1);
    if (nb + k < 32) acc |= v << nb, nb += k;
    else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
    k = oc, v = ofs[i] & ((1 << k) - 1);
    if (nb + k < 32) acc |= v << nb, nb += k;
    else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
  }
  // final states: match length, offset, literal length
  for (const [st, lg] of [[mlS, mlT.log], [ofS, ofT.log], [llS, llT.log]]) {
    k = lg, v = st & ((1 << k) - 1);
    if (nb + k < 32) acc |= v << nb, nb += k;
    else { if (pos <= lim) dv.setInt32(pos, acc | (v << nb), true); pos += 4; acc = v >>> (32 - nb); nb += k - 32; }
  }
  const s = closeStream(dv, o, size, pos, acc, nb);
  if (s <= 0) throw new OutputTooSmall();
  return s;
}

function generateCodes(c) {
  for (let i = 0, n = c.seqCount; i < n; ++i) {
    const ll = c.litLengths[i], ml = c.matchLengths[i];
    c.llCodes[i] = ll >= 64 ? hib(ll) + 19 : LL_CODE[ll];
    c.ofCodes[i] = hib(c.offsets[i]);
    c.mlCodes[i] = ml >= 128 ? hib(ml) + 36 : ML_CODE[ml];
  }
  if (c.longField == 1) c.llCodes[c.longPos] = MAX_LL;
  if (c.longField == 2) c.mlCodes[c.longPos] = MAX_ML;
}

// Compresses block src[start, start + size) to out[o, o + room); 0 when it
// does not pay (the caller stores the block raw).
function compressBlock(c, src, dv, start, size, out, o, room) {
  if (size < MIN_BLOCK_SIZE + SIZE_OF_BLOCK_HEADER + 1) return 0;
  const p = c.p, newBase = start + size - p.windowSize;
  if (c.windowBase < newBase) c.windowBase = newBase;
  c.litLength = 0, c.seqCount = 0, c.longField = 0;
  const lastLiterals = doubleFast(c, src, dv, start, size);
  const lp = start + size - lastLiterals;
  c.literals.set(src.subarray(lp, lp + lastLiterals), c.litLength);
  c.litLength += lastLiterals;
  generateCodes(c);
  const litSize = encodeLiterals(c, out, o, room);
  let seqSize;
  try {
    seqSize = compressSequences(c, out, o + litSize, room - litSize);
  } catch (e) {
    if (!(e instanceof OutputTooSmall)) throw e;
    // the sequences do not fit: store the block raw (zstd-java 0.1.15)
    c.prevCandidate = c.hufPrev, c.tempCandidate = c.hufTemp;
    return 0;
  }
  const total = litSize + seqSize;
  // Not committed: the block is stored raw, so the decoder never sees a
  // Huffman table built for it; drop it as a candidate, or a later block
  // reusing it (treeless literals) could not be decoded. (zstd-java
  // fix/stale-huffman-table; inherited from aircompressor 3.16.)
  if (total == 0 || total > size - minimumGain(size)) {
    c.prevCandidate = c.hufPrev, c.tempCandidate = c.hufTemp;
    return 0;
  }
  c.commit();
  return total;
}

/**
 * Compresses `data` to one zstd frame with its content size and an XXH64
 * checksum: byte for byte what zstd-java writes.
 * @param {ArrayBufferView} data the bytes of any typed array, DataView or Buffer
 * @returns {Uint8Array}
 */
export function compress(data) {
  if (!ArrayBuffer.isView(data)) throw new TypeError('compress: expected a typed array, DataView or Buffer');
  if (!(data instanceof u8)) data = new u8(data.buffer, data.byteOffset, data.byteLength);
  const n = data.length;
  if (n > MAX_INPUT) throw new RangeError(`compress: input of ${n} bytes exceeds the limit of ${MAX_INPUT}`);
  const p = parameters(n), c = context(p, n);
  // zstd-java's buffer is maxCompressedLength; the slack takes over-writes
  const cap = maxCompressedLength(n);
  if (STAGE.length < cap + 16) STAGE = new u8(cap + 16), STAGEV = new DataView(STAGE.buffer);
  const out = STAGE;
  OUT = out, OUTV = STAGEV;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  out[0] = 0x28, out[1] = 0xb5, out[2] = 0x2f, out[3] = 0xfd;
  let o = 4;
  const csd = (n >= 256 ? 1 : 0) + (n >= 65792 ? 1 : 0), single = p.windowSize >= n;
  out[o++] = (csd << 6) | 4 | (single ? 32 : 0);
  if (!single) {
    const base = 1 << hib(p.windowSize), exponent = hib(base);
    out[o++] = ((exponent - MIN_WINDOW_LOG) << 3) | ((p.windowSize - base) / (base / 8));
  }
  if (csd == 0) { if (single) out[o++] = n; }
  else if (csd == 1) out[o] = n - 256, out[o + 1] = (n - 256) >>> 8, o += 2;
  else out[o] = n, out[o + 1] = n >>> 8, out[o + 2] = n >>> 16, out[o + 3] = n >>> 24, o += 4;
  let blockSize = p.blockSize, remaining = n, ip = 0;
  do {
    const last = blockSize >= remaining;
    blockSize = Math.min(blockSize, remaining);
    let size = 0;
    if (blockSize > 0) size = compressBlock(c, data, dv, ip, blockSize, out, o + 3, cap - o - 3);
    let header;
    if (size == 0) {
      header = (last ? 1 : 0) | (blockSize << 3);
      out.set(data.subarray(ip, ip + blockSize), o + 3);
      size = blockSize;
    } else header = (last ? 1 : 0) | (2 << 1) | (size << 3);
    out[o] = header, out[o + 1] = header >>> 8, out[o + 2] = header >>> 16;
    o += 3 + size;
    ip += blockSize;
    remaining -= blockSize;
  } while (remaining > 0);
  const h = xxh64lo(data, 0, n);
  out[o] = h, out[o + 1] = h >>> 8, out[o + 2] = h >>> 16, out[o + 3] = h >>> 24;
  return out.slice(0, o + 4);
}

// Internal, not part of the API (and not in compress.d.ts): the tests check
// the normalization that replaces Java's 64-bit arithmetic against BigInt.
export { normalizeCounts as _normalizeCounts };
