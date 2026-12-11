# Bridge v3 hardware (FPGA)

Hardware notes for bridge v3: a Sipeed Tang Primer 20K (Gowin GW2A-18) on
its Dock, added as an RX coprocessor beside the ESP32-S3 of bridge v2
(`hardware/bridge-s3/`): it takes the I/Q converter and decodes the whole
span. The plan is `doc/plans/bridge-v3/PLAN.md`.

## Modules

| Module | Images | Description | Status |
|---|---|---|---|
| Tang Primer 20K core + Dock | `modules/tang-primer-20k-*.png` | `modules/tang-primer-20k.md` | from vendor documents; JTAG and the PMOD0/PMOD1 pin map confirmed on the board |

## Wiring

`layout/wiring.html`: the drawing of every wire, pin to pin, with the
wire list, parts and checks (open it locally).

`wiring.md`: the WM8782 straight to the FPGA, the FPGA's I/Q on to the
S3 (its only source, through 330 Ω); the SPI link to the S3; power, ground, placement, the Dock's settings, spare pins and the
first power-up checks (draft).

## Reference documents

`docs/README.md`: the schematics, Gowin manuals and datasheets used here,
what each one settles, and what is still missing. The PDFs themselves stay
local (not committed).
