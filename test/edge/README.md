# Edge frames

Small hand-built frames that pin decoder rules. `_INVALID` frames must be
rejected; the others must decode. They came out of reviewing zstd-java 0.1.15
against libzstd 1.5.7.

| frame | what it is |
|---|---|
| `e09c_zeroseq_extra_INVALID.zst` | a compressed block whose 1-byte sequence count is 0, followed by an extra byte |
| `e10_repeat_rle_tables.zst` | two compressed blocks; the second repeats the first's RLE sequence tables, so its sequences section is the modes byte and a 1-byte bitstream. Valid: libzstd decodes it to 16 bytes |
| `e13b_win1k_cblock_1025_INVALID.zst` | a 1025-byte compressed block in a frame with a 1 KiB window |
| `e14_win1k_decoded_1031_INVALID.zst` | a compressed block that decodes to 1031 bytes in a frame with a 1 KiB window |
| `huffman-table-per-frame_INVALID.zst` | a frame that loads a Huffman table (`zstd -19 --no-check` of a word list), then a checksum-less frame whose only block uses treeless literals. The second frame never sent a table; a decoder that keeps the previous frame's table decodes it to garbage |

`edge.py` builds the `eNN_*` frames: `python3 edge.py outDir`.
