# @replikativ/zstd

Zstandard decompression in plain JavaScript that verifies frame checksums. It is
one ES module with no dependencies, about 14 KB minified (6 KB gzipped). It needs
only typed arrays, so the same code runs in browsers and server runtimes. It is
tested on V8 (Node), JavaScriptCore (Bun) and SpiderMonkey (gjs).

```js
import { decompress } from '@replikativ/zstd';

const bytes = decompress(compressed); // Uint8Array in, Uint8Array out
```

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

Not supported: dictionaries, which throw an error, and streaming input. The
module only decompresses.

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

Run `npm run bench` to measure on the test fixtures, or
`node bench/bench.mjs <dir>` for a directory of `.zst` files.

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
- that every bit flip in a checksummed frame is rejected;
- fuzzed and truncated input;
- XXH64 against a BigInt implementation of the specification.

The suite runs once with WebAssembly and once without (`--jitless`). CI also
runs it on Bun.

## License

MIT. Copyright (c) 2020 Arjun Barrett (fzstd); copyright (c) 2026 replikativ
contributors. XXH64 is Yann Collet's algorithm, implemented here from its
specification.
