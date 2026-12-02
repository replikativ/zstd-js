# @replikativ/zstd

Zstandard in plain JavaScript: decompression that verifies frame checksums, and
compression. Each is one ES module with no dependencies, needing only typed
arrays, so the same code runs in browsers and server runtimes. Both are tested
on V8 (Node), JavaScriptCore (Bun) and SpiderMonkey (gjs).

```js
import { decompress } from '@replikativ/zstd';
import { compress } from '@replikativ/zstd/compress';

const frame = compress(bytes);      // Uint8Array in, Uint8Array out
const back = decompress(frame);
```

| module | minified | gzipped |
|---|---|---|
| `@replikativ/zstd` (decompression) | 14.1 KB | 6.3 KB |
| `@replikativ/zstd/compress` (compression; bundled alone, it keeps only the checksum from the decoder module) | 24.7 KB | 10.2 KB |

It started as [fzstd](https://github.com/101arrowz/fzstd) and rewrites its
decoding loops. Compared with fzstd:

- **Checksums are verified.** A frame that carries an XXH64 checksum is checked,
  so corrupted data raises an error instead of decoding to wrong bytes. fzstd skips
  the check.
- **2 to 2.4 times faster** on V8, JavaScriptCore and SpiderMonkey.
- **Errors are explicit.** Invalid input, including truncated or damaged frames,
  throws `ZstdError`. It never hangs, and it never fails with another kind of
  error from inside the decoder.

## API

```ts
decompress(data: Uint8Array, out?: Uint8Array, verify = true): Uint8Array
```

- **Input:** one or more frames; skippable frames are ignored.
- **`out`:** if given, the result is a view of it, and it must be large enough.
  Otherwise the output is allocated, sized exactly when frames declare their size.
- **`verify = false`:** skips checksum verification.

`ZstdError` is the error class. `xxh64Backend()` reports which checksum
implementation is in use.

Not supported: dictionaries, which throw an error, and streaming input.

```ts
// @replikativ/zstd/compress
compress(data: Uint8Array): Uint8Array
maxCompressedLength(n: number): number
```

`compress` writes one frame with the content size and an XXH64 checksum. Its
output is byte for byte what [zstd-java](https://github.com/replikativ/zstd-java)
writes for the same input: it is a port of zstd-java's compressor, zstd's
level-3 double-fast strategy. The JVM and the browser therefore produce the
same blobs. There is one level; on database index nodes it compresses exactly
as well as the reference library at level 3.

## Checksums and WebAssembly

XXH64 needs 64-bit multiplication, which JavaScript can only emulate, at about
350 MB/s. So the module embeds an 837-byte WebAssembly build of XXH64, which
runs at native speed. Its source is in `xxh64/`, and `xxh64/build.sh`
regenerates it.

The module is compiled on first use. If WebAssembly is unavailable (an older
runtime, or a content security policy without `wasm-unsafe-eval`), checksums use
the JavaScript implementation instead. Both give the same results, and the tests
run both.

## Performance

Throughput in MB/s on database index nodes of about 6 KB, with checksums, on a
busy machine:

| engine | fzstd | @replikativ/zstd | native zstd |
|---|---|---|---|
| V8 (Node 24) | 106 | 215 | 382 (node:zlib) |
| JavaScriptCore (Bun 1.3) | 126 | 241 | 483 (Bun) |
| SpiderMonkey 140 (gjs) | 64 | 128 | – |

Compression, in MB/s on the same index nodes (18.3 MB in 2,964 nodes), and on
the compressor's test inputs (10 MB, text to random):

| engine | nodes | test inputs | native zstd level 3 (nodes / test inputs) |
|---|---|---|---|
| V8 (Node 24) | 77 | 75 | 173 / 236 (node:zlib) |
| JavaScriptCore (Bun 1.3) | 99 | 108 | 165 / 252 (Bun) |
| SpiderMonkey 140 (gjs) | 39 | 52 | – |

Compressed sizes are those of zstd-java, and on the nodes those of the
reference library at level 3 (ratio 5.80 for both).

Run `npm run bench` to measure on the test fixtures, or
`node bench/bench.mjs <dir>` for a directory of `.zst` files and
`node bench/compress.mjs <dir>` for a directory of `.raw` files.

## Testing

```sh
npm test
```

This needs Node 22.15 or newer, because the reference zstd library in
`node:zlib` is the oracle. The tests check:

- frames written by [zstd-java](https://github.com/replikativ/zstd-java),
  generated reproducibly with `test/gen-fixtures.clj`;
- the reference encoder at levels 1 to 19, with and without checksums and
  content sizes;
- concatenated and skippable frames;
- zstd's own golden vectors (`test/golden`, BSD): valid frames decode as libzstd
  decodes them, invalid ones are rejected, and the compression inputs
  round-trip;
- frames that break the format's limits: a block larger than its window, and
  data after the last frame;
- that every bit flip in a checksummed frame is rejected;
- fuzzed and truncated input;
- XXH64 against a BigInt implementation of the specification.

For compression (`test/compress.mjs`):

- byte identity with zstd-java 0.1.15 on 103 frames: the decompression fixtures
  and `test/compress-fixtures`, seeded inputs that reach the compressor's rarer
  paths (long literals and matches, RLE and raw blocks, raw and FSE-coded
  Huffman weights, Huffman table reuse across blocks, the FSE normalization
  corner case, windows smaller than the input), generated reproducibly with
  `test/gen-compress-fixtures.clj`;
- round trips through the reference decoder and ours, over seeded inputs of
  many shapes from 0 bytes to 1 MiB;
- the FSE count normalization, which replaces Java's 64-bit arithmetic with
  exact double arithmetic, against a BigInt transcription of the Java code.

Both suites run once with WebAssembly and once without (`--jitless`). CI also
runs them on Bun.

## License

The decoder (`zstd.mjs`) is MIT: copyright (c) 2020 Arjun Barrett (fzstd),
copyright (c) 2026 replikativ contributors (`LICENSE`). The compressor
(`compress.mjs`) is a port of zstd-java, derived from aircompressor, and is
under the Apache License 2.0 (`LICENSE-APACHE`, `NOTICE`). XXH64 is Yann
Collet's algorithm, implemented here from its specification.
