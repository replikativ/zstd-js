# zstd golden vectors

Data files from the Zstandard reference repository (https://github.com/facebook/zstd,
commit a0f279f, `tests/golden-compression`, `tests/golden-decompression`,
`tests/golden-decompression-errors`), used as test inputs only. Zstandard is
dual-licensed BSD / GPLv2; these files are used under the BSD license, a copy of
which is in `LICENSE-zstd`.

- `compression/`: inputs that once broke compressors; every frame we write must
  decode with libzstd to the input.
- `decompression/`: valid frames; we must decode them as libzstd does.
- `decompression-errors/`: invalid frames; we must reject them.
