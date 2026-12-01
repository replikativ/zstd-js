/** Thrown for any input that is not valid zstd data, including checksum mismatches. */
export class ZstdError extends Error {}

/**
 * Decompresses zstd data: one or more frames; skippable frames are ignored.
 * @param data the compressed bytes
 * @param out where to decompress to; must be large enough. The result is a view of it.
 * @param verify check frame checksums where frames carry them (default true)
 * @returns the decompressed bytes
 */
export function decompress(data: Uint8Array, out?: Uint8Array, verify?: boolean): Uint8Array;

/** Low 32 bits of XXH64(bytes[start, end)) with seed 0, as zstd frame checksums store it. */
export function xxh64lo(bytes: Uint8Array, start: number, end: number): number;

/** The same hash, always in JavaScript (the fallback when WebAssembly is unavailable). */
export function xxh64js(bytes: Uint8Array, start: number, end: number): number;

/** Which XXH64 implementation checksums use. */
export function xxh64Backend(): 'wasm' | 'js';
