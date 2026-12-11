#!/usr/bin/env python3
"""tb_trk's samples: each slot's tone frequency and level, against what the slot should show."""
import sys
import numpy as np
d = np.loadtxt(sys.argv[1] if len(sys.argv) > 1 else "out/tb_trk.txt")
ok = True
for slot, fs, want_hz, want in ((0, 12000, 500, "tone"), (1, 12000, 0, "tone"), (3, 3000, 2500, "out of band")):
    r = d[d[:, 0] == slot]
    x = (r[:, 1] + 1j * r[:, 2])[len(r) // 4:]          # past the CIC's start
    lvl = 20 * np.log10(np.sqrt(np.mean(np.abs(x) ** 2)) / 32768 + 1e-12)
    hz = np.angle(np.mean(x[1:] * np.conj(x[:-1]))) * fs / (2 * np.pi)
    if want == "tone":
        good = abs(hz - want_hz) < 2 and abs(lvl + 6.0) < 0.5      # the input: -6 dBFS
    else:
        good = lvl < -40
    ok &= good
    print(f"slot {slot}: {len(r)} samples, {hz:+8.1f} Hz, {lvl:6.1f} dBFS ({want} at {want_hz} Hz): {'ok' if good else 'FAIL'}")
# slot 2: 36 dB of gain on nothing (the tone on a CIC null): the floors' DC was -0.625 LSB before the
# gain (-40 LSB after it); rounded, ~1.5 LSB on Q at 36 dB (0.02 LSB before it)
r = d[d[:, 0] == 2]
x = (r[:, 1] + 1j * r[:, 2])[len(r) // 4:]
dc = np.mean(x)
good = len(x) > 20 and abs(dc) < 2.0
ok &= good
print(f"slot 2: {len(r)} samples, DC {dc.real:+.2f} {dc.imag:+.2f}j LSB at 36 dB (rounding): {'ok' if good else 'FAIL'}")
print("PASS" if ok else "FAIL")
