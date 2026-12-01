/* XXH64 low 32 bits (seed 0) for zstd frame checksums; wasm is little endian. */
typedef unsigned long long u64;
typedef unsigned int u32;
#define P1 0x9E3779B185EBCA87ULL
#define P2 0xC2B2AE3D27D4EB4FULL
#define P3 0x165667B19E3779F9ULL
#define P4 0x85EBCA77C2B2AE63ULL
#define P5 0x27D4EB2F165667C5ULL
static inline u64 rotl(u64 x, int r) { return (x << r) | (x >> (64 - r)); }
static inline u64 r64(const unsigned char *p) { u64 v; __builtin_memcpy(&v, p, 8); return v; }
static inline u32 r32(const unsigned char *p) { u32 v; __builtin_memcpy(&v, p, 4); return v; }
static inline u64 round(u64 a, u64 i) { return rotl(a + i * P2, 31) * P1; }
static inline u64 merge(u64 h, u64 v) { return (h ^ round(0, v)) * P1 + P4; }
__attribute__((export_name("h"))) u32 h(const unsigned char *p, u32 len) {
  const unsigned char *e = p + len;
  u64 h;
  if (len >= 32) {
    u64 v1 = P1 + P2, v2 = P2, v3 = 0, v4 = -P1;
    for (const unsigned char *lim = e - 32; p <= lim; p += 32) {
      v1 = round(v1, r64(p)); v2 = round(v2, r64(p + 8));
      v3 = round(v3, r64(p + 16)); v4 = round(v4, r64(p + 24));
    }
    h = rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18);
    h = merge(h, v1); h = merge(h, v2); h = merge(h, v3); h = merge(h, v4);
  } else h = P5;
  h += len;
  for (; p + 8 <= e; p += 8) h = rotl(h ^ round(0, r64(p)), 27) * P1 + P4;
  if (p + 4 <= e) { h = rotl(h ^ (r32(p) * P1), 23) * P2 + P3; p += 4; }
  for (; p < e; p++) h = rotl(h ^ (*p * P5), 11) * P1;
  h ^= h >> 33; h *= P2; h ^= h >> 29; h *= P3; h ^= h >> 32;
  return (u32)h;
}
