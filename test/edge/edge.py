# Hand-built edge frames. usage: python3 edge.py outDir
import os, struct, sys

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
MAGIC = struct.pack('<I', 0xFD2FB528)

def bh(size, btype, last):
    v = (size << 3) | (btype << 1) | (1 if last else 0)
    return bytes([v & 255, (v >> 8) & 255, (v >> 16) & 255])

def hdr(single=False, wd=None, fcs=None, fcf=None, chk=False):
    # fcs: content size; fcf: field code
    fhd = 0
    if single: fhd |= 0x20
    if chk: fhd |= 0x04
    body = b''
    if not single:
        body += bytes([wd])
    if fcf is None:
        fcf = 0
    fhd |= fcf << 6
    if fcf == 0 and single:
        body += bytes([fcs])
    elif fcf == 1:
        body += struct.pack('<H', fcs - 256)
    elif fcf == 2:
        body += struct.pack('<I', fcs)
    elif fcf == 3:
        body += struct.pack('<Q', fcs)
    return MAGIC + bytes([fhd]) + body

def raw_lits(b):
    n = len(b)
    if n < 32: return bytes([n << 3]) + b
    if n < 4096: return bytes([((n & 15) << 4) | 0b0100, n >> 4]) + b
    return bytes([((n & 15) << 4) | 0b1100, (n >> 4) & 255, n >> 12]) + b

cases = {}
data = bytes((i * 7 + 3) & 255 for i in range(200000))

cases['e01_win1k_raw1024'] = hdr(wd=0) + bh(1024, 0, True) + data[:1024]
cases['e02_win1k_raw1025_INVALID'] = hdr(wd=0) + bh(1025, 0, True) + data[:1025]
cases['e03_win1536_raw1536'] = hdr(wd=4) + bh(1536, 0, True) + data[:1536]
cases['e04_ss5000_raw5000'] = hdr(single=True, fcs=5000, fcf=1) + bh(5000, 0, True) + data[:5000]
cases['e05_ss5000_raw2500x2'] = hdr(single=True, fcs=5000, fcf=1) + bh(2500, 0, False) + data[:2500] + bh(2500, 0, True) + data[2500:5000]
cases['e06_ss0_empty'] = hdr(single=True, fcs=0) + bh(0, 0, True)
cases['e06b_noss_nofcs_empty'] = hdr(wd=0) + bh(0, 0, True)
cases['e06c_noss_fcs_empty_rle0'] = hdr(wd=0) + bh(0, 1, True) + b'\x00'
cases['e07_win1k_rle1024'] = hdr(wd=0) + bh(1024, 1, True) + b'A'
cases['e07b_win1k_rle1025_INVALID'] = hdr(wd=0) + bh(1025, 1, True) + b'A'
cases['e08_win1M_rle131072'] = hdr(wd=(20 - 10) << 3) + bh(131072, 1, True) + b'B'
cases['e08b_win1M_rle131073_INVALID'] = hdr(wd=(20 - 10) << 3) + bh(131073, 1, True) + b'B'
cases['e08c_ss200000_raw131072_raw68928'] = hdr(single=True, fcs=200000, fcf=2) + bh(131072, 0, False) + data[:131072] + bh(68928, 0, True) + data[131072:200000]
cases['e08d_ss200000_raw131073_INVALID'] = hdr(single=True, fcs=200000, fcf=2) + bh(131073, 0, False) + data[:131073] + bh(68927, 0, True) + data[131073:200000]
# compressed block, raw literals, 2-byte zero sequence count
lit = data[:300]
blk = raw_lits(lit) + b'\x80\x00'
cases['e09_zeroseq_2byte'] = hdr(wd=(20 - 10) << 3) + bh(len(blk), 2, True) + blk
blk = raw_lits(lit) + b'\x00'
cases['e09b_zeroseq_1byte'] = hdr(wd=(20 - 10) << 3) + bh(len(blk), 2, True) + blk
blk = raw_lits(lit) + b'\x00\x00'
cases['e09c_zeroseq_extra_INVALID'] = hdr(wd=(20 - 10) << 3) + bh(len(blk), 2, True) + blk
# repeat of RLE tables: block 2 has a 2-byte sequences section after the count
b1 = raw_lits(b'abcd') + bytes([0x01, 0x54, 4, 2, 1, 0x07])
b2 = raw_lits(b'wxyz') + bytes([0x01, 0xFC, 0x07])
cases['e10_repeat_rle_tables'] = hdr(single=True, fcs=16) + bh(len(b1), 2, False) + b1 + bh(len(b2), 2, True) + b2
# single segment, FCS 1 byte 200, compressed block (raw lits + zero seq) of 200+2 > 200 => invalid; and 198 lits
blk = raw_lits(data[:198]) + b'\x00'   # 2-byte lit header + 198 + 1 = 201 > 198 content
cases['e12_ss198_cblock201_INVALID'] = hdr(single=True, fcs=198) + bh(len(blk), 2, True) + blk
# compressed block of exactly blockSizeMax (window 1 KiB): raw literals 1021 + 2-byte header + 1 seq byte = 1024
blk = raw_lits(data[:1021]) + b'\x00'
assert len(blk) == 1024, len(blk)
cases['e13_win1k_cblock_exactly_1024'] = hdr(wd=0) + bh(len(blk), 2, True) + blk
blk = raw_lits(data[:1022]) + b'\x00'
cases['e13b_win1k_cblock_1025_INVALID'] = hdr(wd=0) + bh(len(blk), 2, True) + blk
# compressed block whose decoded size exceeds the 1 KiB window: 4 literals + match of length 3000 (offset 4)
# ML code for 3000: ML codes 43.. ; use ML code 52 (base 65539)? too big. ML code 45: base 259? Use table:
ML_BASE = [3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,37,39,41,43,47,51,59,67,83,99,131,259,515,1027,2051,4099,8195,16387,32771,65539]
ML_BITS = [0]*32 + [1,1,1,1,2,2,3,3,4,4,5,7,8,9,10,11,12,13,14,15,16]
# match length 2051 -> code 47 (base 2051, 10 bits extra=0)
code = 46  # base 1027, 10 extra bits
# bitstream: LL extra (0 bits), ML extra 10 bits = 0, OF extra 2 bits = 3, marker
# written order: ll bits, ml bits, of bits, then marker -> bit layout LSB first: ml(10 zeros) then of(2 ones) then marker
bits = (0) | (3 << 10) | (1 << 12)
bs = bytes([bits & 255, bits >> 8])
blk = raw_lits(b'abcd') + bytes([0x01, 0x54, 4, 2, code]) + bs
cases['e14_win1k_decoded_1031_INVALID'] = hdr(wd=0) + bh(len(blk), 2, True) + blk
cases['e15_skippable_only'] = struct.pack('<II', 0x184D2A5F, 3) + b'xyz'
small = hdr(single=True, fcs=5) + bh(5, 0, True) + b'hello'
for n in (1, 2, 3, 4, 7):
    cases[f'e16_trailing_{n}_INVALID'] = small + b'\x00' * n
cases['e17_reserved_bit_INVALID'] = MAGIC + bytes([0x20 | 0x08, 5]) + bh(5, 0, True) + b'hello'
# content size mismatch
cases['e18_fcs_mismatch_INVALID'] = hdr(single=True, fcs=6) + bh(5, 0, True) + b'hello'
# FCS present, non-single-segment, window smaller than content (multi-block raw at window size)
cases['e19_win1k_fcs3000_raw1024x2_952'] = hdr(wd=0, fcs=3000, fcf=1) + bh(1024, 0, False) + data[:1024] + bh(1024, 0, False) + data[1024:2048] + bh(952, 0, True) + data[2048:3000]
# 1-byte FCS in single segment with checksum? skip; multi frame with skippable between
cases['e20_multi_skip'] = small + struct.pack('<II', 0x184D2A50, 0) + small + struct.pack('<II', 0x184D2A5A, 2) + b'..' + cases['e19_win1k_fcs3000_raw1024x2_952']
for k, v in cases.items():
    open(os.path.join(out, k + '.zst'), 'wb').write(v)
print(len(cases))
