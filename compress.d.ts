/**
 * Compresses `data` to one zstd frame with its content size and an XXH64
 * checksum: byte for byte what zstd-java writes (zstd's level-3 double-fast
 * strategy).
 */
export function compress(data: Uint8Array): Uint8Array;

/** An upper bound of compress(data).length for data.length == n. */
export function maxCompressedLength(n: number): number;
