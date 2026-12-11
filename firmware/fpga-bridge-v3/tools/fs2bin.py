#!/usr/bin/env python3
"""Gowin .fs (ASCII bits, // comments) to the raw image the configuration
flash holds (MSB first), for POST /fpga-ota on the S3.

    tools/fs2bin.py out/bridge/impl/pnr/bridge.fs out/bridge.bin
"""
import sys


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__.strip())
        return 2
    bits = []
    with open(sys.argv[1], encoding="ascii") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("//"):
                continue
            if set(line) - {"0", "1"}:
                print(f"not a bit line: {line[:40]!r}", file=sys.stderr)
                return 1
            bits.append(line)
    s = "".join(bits)
    if len(s) % 8:
        print(f"{len(s)} bits: not whole bytes", file=sys.stderr)
        return 1
    data = int(s, 2).to_bytes(len(s) // 8, "big")
    with open(sys.argv[2], "wb") as f:
        f.write(data)
    print(f"{sys.argv[2]}: {len(data)} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
