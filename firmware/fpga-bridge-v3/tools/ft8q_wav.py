#!/usr/bin/env python3
"""The FPGA's FT8 channel samples (GET /fpga-iq: "FT8Q") as 12 kHz USB audio,
a 16-bit WAV that WSJT-X's jt9 reads: the reference for the bridge's own
decoder on exactly the samples its spectrogram saw.

  ft8q_wav.py in.bin out.wav [--gain dB]

The channel's 0 Hz is audio 1600 Hz; it is 3.2 kHz complex, so the audio
covers 150..3050 Hz (the FIR's passband)."""
import struct
import sys
import wave

import numpy as np
from scipy.signal import resample_poly


def load(path):
    b = open(path, 'rb').read()
    if b[:4] != b'FT8Q':
        raise SystemExit(f'{path}: not FT8Q')
    utc, n, fs = struct.unpack_from('<qII', b, 4)
    raw = np.frombuffer(b, dtype=np.uint8, count=n * 6, offset=20).reshape(n, 2, 3).astype(np.int32)
    v = raw[..., 0] | raw[..., 1] << 8 | raw[..., 2] << 16
    v = np.where(v & 0x800000, v - 0x1000000, v)
    return utc, fs, v[:, 0] + 1j * v[:, 1]


def to_audio(x, fs, gain_db=0.0):
    y = resample_poly(x, 15, 4) if fs == 3200 else resample_poly(x, 12000, fs)
    t = np.arange(len(y)) / 12000.0
    a = np.real(y * np.exp(2j * np.pi * 1600.0 * t))
    rms = np.sqrt(np.mean(a * a)) or 1.0
    a = a / rms * 3000.0 * 10 ** (gain_db / 20)   # noise well inside 16 bits
    return np.clip(a, -32767, 32767).astype(np.int16)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    gain = float(sys.argv[sys.argv.index('--gain') + 1]) if '--gain' in sys.argv else 0.0
    if '--gain' in sys.argv:
        args.remove(sys.argv[sys.argv.index('--gain') + 1])
    utc, fs, x = load(args[0])
    a = to_audio(x, fs, gain)
    with wave.open(args[1], 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(12000)
        w.writeframes(a.tobytes())
    print(f'{args[1]}: utc {utc}, {len(x)} samples, rms {np.sqrt(np.mean(np.abs(x) ** 2)):.0f}, peak {np.max(np.abs(x)):.0f}')


if __name__ == '__main__':
    main()
