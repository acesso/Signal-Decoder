#!/usr/bin/env python3
"""The OSD engine's generator (rtl/osd_eng.v), from ft8_lib's (lib/ft8_lib/ft8/constants.c):

  rtl/osd_gen.hex  row k of the (174,91) code's generator is the unit vector k then 83 parity bits;
                   the parity bits of row k in 3 words of 36 bits (0-35, 36-71, 72-82), one a line,
                   9 hex digits, word 3k + w: 273 lines (one block RAM)

As esp32-cat-bridge/main/ft8_deep.c's gen_init: parity bit p of row k is bit k of the table's row p
(byte k / 8, from bit 7 down). Run from firmware/fpga-bridge-v3: python3 tools/gen_osd_rom.py
"""
import re

src = open('../../lib/ft8_lib/ft8/constants.c').read()
body = re.search(r'kFTX_LDPC_generator\[[^\]]*\]\[[^\]]*\]\s*=\s*\{(.*?)\};', src, re.S).group(1)
body = re.sub(r'//[^\n]*', '', body)
vals = [int(x, 16) for x in re.findall(r'0x([0-9a-fA-F]+)', body)]
M, K, KB = 83, 91, 12
assert len(vals) == M * KB, len(vals)

lines = []
for k in range(K):
    par = 0
    for p in range(M):
        if vals[p * KB + k // 8] & (0x80 >> (k % 8)):
            par |= 1 << p
    for w in range(3):
        lines.append(f'{(par >> (36 * w)) & ((1 << 36) - 1):09x}')
open('rtl/osd_gen.hex', 'w').write('\n'.join(lines) + '\n')
print(f'{len(lines)} words; row 0 parity {bin(sum(1 << p for p in range(M) if vals[p * KB] & 0x80)).count("1")} ones')
