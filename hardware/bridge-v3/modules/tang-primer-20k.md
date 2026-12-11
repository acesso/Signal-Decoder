---
component: Sipeed Tang Primer 20K (core board GW2A-LV18PG256C8/I7) on the Tang Primer 20K Dock
images:
  - tang-primer-20k-dock-top-annotated.png
  - tang-primer-20k-dock-bottom-pinmap.png
  - tang-primer-20k-dock-with-core.png
  - tang-primer-20k-core-annotated.png
  - tang-primer-20k-core-front.png
  - tang-primer-20k-core-back.png
role: bridge v3's RX coprocessor — decodes the whole I/Q span, the S3 coordinates (see doc/plans/bridge-v3/PLAN.md)
status: from the vendor schematics, manuals and photos; the user's board is Dock **3714**; JTAG and the PMOD0/PMOD1 pin map confirmed on it (2026-11-29)
---

# Tang Primer 20K + Dock

Two boards: a **core board** shaped like a DDR3 SODIMM (204 gold fingers),
and the **Dock** carrier it plugs into. Sources:
[Sipeed wiki](https://en.wiki.sipeed.com/hardware/en/tang/tang-primer-20k/primer-20k.html),
[datasheet v1.0](https://dl.sipeed.com/fileList/TANG/Primer_20K/01_Specification/Sipeed%20Tang%20Primer%2020K%20Datasheet%20V1.0.pdf),
[example repo](https://github.com/sipeed/TangPrimer-20K-example) (its pin tables).

## Core board

| Item | Value | Source |
|---|---|---|
| FPGA | Gowin GW2A-LV18PG256C8/I7 (GW2A-18, BGA256), core 1.0 V | datasheet |
| Logic | 20,736 LUT4, 15,552 FF | datasheet |
| RAM inside the FPGA | 828 Kbit block SRAM (46 blocks), 41,472 bit shadow SRAM | datasheet |
| DSP | 48 multipliers 18×18 (also 9×9, 36×36), 54-bit accumulators | datasheet |
| PLLs | 4 | datasheet |
| DDR3 | 1 Gbit (128 MB), 16-bit | datasheet, example repo |
| Flash | 32 Mbit SPI NOR (holds the bitstream) | datasheet |
| Clock | 27 MHz oscillator on pin **H11** | wiki, example repo |
| Reset | **T10** (the Dock's S0 button) | example repo |
| User IOs | 103 (8 are 1.5 V input-only, 4 JTAG, 1 reset) | datasheet |
| IO banks | banks 0, 1, 7 at 3.3 V by default (R5/R9 set it) | wiki |
| Power | 5 V ±10 %, 0.5 A (through the fingers or the SH1.0 connector) | datasheet |
| microSD slot | 4-bit SD: CLK **N10**, CMD **R14**, D0 **M8**, D1 **M7**, D2 **M10**, D3 **N11**, card detect **D15**; banks 2/3 at 3.3 V, so SD High Speed (25 MB/s) at most, no UHS-I | SOM schematic |
| Also | 8-pin SPI LCD FPC | datasheet |
| Size | 67.6 × 30.0 mm | datasheet |
| Debug connector | SH1.0 8-pin, **GND, TX, RX, TDI, TCK, TDO, TMS, 5V0** (read off the back photo) | photo |

## Dock

| Item | What | FPGA pins |
|---|---|---|
| Power | DC 5525 jack, **6–12 V** (silkscreen "6V~12V= DC INPUT"), regulated to 5 V on the Dock | — |
| USB-JTAG & UART | BL702 on the "USB-JTAG" Type-C; loads bitstreams, serial console. Shows up as FTDI `0403:6010` "SIPEED JTAG Debugger": interface 0 JTAG, interface 1 UART | UART TX M11, RX T13 |
| User USB | USB3317 ULPI PHY, "USB-OTG" Type-C, DEVICE/HOST slide switch | stp K11, clk T15, nxt K13, dir K12, rst F10 |
| Ethernet | RTL8201F, 10/100, RMII, RJ45 | clk50 A9, txd D16/E14, txen E16, rxd F15/C9, crs M6, mdc F14, mdio F16 |
| HDMI | DVI TX from the FPGA | not found |
| Audio out | PT8211 16-bit stereo DAC → LPA4809 headphone amp → 3.5 mm jack. **No audio input.** | BCK N15, WS P16, DIN P15, amp enable R16 |
| LEDs 0–5 | | C13, A13, N16, N14, L14, L16 |
| Buttons S0–S4 | 3714 swaps KEY4 and SW0 | T10, T3, T2, D7 (S0–S3: the station display's keys; T10's net is FPGA_RST but it is a plain IO); KEY4 is B10 (reconfigure) in the 3714 net list |
| DIP switch (5) | | C7, E9, E8, T4, T5 in the 3714 net list; T5 reads low (on) with the switches as shipped |
| FPC connectors | RGB LCD (40P), DVP camera (24P), touch (6P), mic array (10P) | share pins with the PMODs |

### PMOD headers (from the Dock schematic, `docs/`)

The Dock's 2 × 6 headers do **not** follow the Digilent PMOD layout: pins
1–2 are **3V3**, pins 3–4 are **GND**, and the signals are on pins 5–12.
Odd pins form one row, even pins the other. On the top side, the
silkscreen names above the headers (`GPIO`, `TP`, `CAM`, `DISPLAY`) are the
FPC connectors' names, not the headers'.

**PMOD0 = J14** (shares the mic array FPC). All its pins are in **bank 3,
fixed at 3.3 V** on the core board.

| Pin | Net | FPGA pin | Notes |
|---|---|---|---|
| 1, 2 | +3V3 | | |
| 3, 4 | GND | | |
| 5 | MIC_LED_CLK | P9 | IOR38B |
| 6 | MIC_LED_DAT | T9 | IOR38A; **also drives the Dock's WS2812 RGB LED** (through 100 Ω) |
| 7 | MIC_DAT1 | T8 | IOR42B |
| 8 | MIC_DAT0 | P8 | IOR42A |
| 9 | MIC_DAT2 | R8 | IOR29B, **GCLKT_3** (global clock input, complement) |
| 10 | MIC_DAT3 | T7 | IOR29A, **GCLKT_3** (global clock input, true) |
| 11 | MIC_BCK | T6 | IOR53B |
| 12 | MIC_WS | P6 | IOR53A |

**PMOD1 = J12** (shares the DVP camera FPC). Banks 2 (fixed 3.3 V), 1 and 0
(3.3 V by default).

| Pin | Net | FPGA pin | Bank |
|---|---|---|---|
| 1, 2 | +3V3 | | |
| 3, 4 | GND | | |
| 5 | DVP_D7 | J14 | 0 |
| 6 | DVP_D6 | J16 | 0 |
| 7 | DVP_D5 | M14 | 1 |
| 8 | DVP_D4 | M15 | 1 |
| 9 | DVP_D0 | T12 | 2 |
| 10 | DVP_D3 | R11 | 2 |
| 11 | DVP_D1 | T11 | 2 |
| 12 | DVP_D2 | P11 | 2 |

**PMOD2 = J6** (RGB LCD blue, HSYNC, VSYNC, DE) and **PMOD3 = J5** (RGB LCD
red/green: R0–R4, G0–G2), same layout. Their FPGA pins, from the bottom
silkscreen: PMOD2 (J6 in the schematic) E15, A15, A14, C12 / D14, B14, B13, B12;
PMOD3 (J5 in the schematic) B11, D11, N7, N8 / A11, N6, N9, L9 (banks 1, 7
and 3). The silkscreen's PMOD3 is the schematic's J5 (RGB LCD red/green);
its labels match the schematic's nets pin for pin.

The silkscreen on the Dock's bottom (the photo) agrees with the schematic.
It prints the FPGA pin at each header pin, and **this project names Dock
pins by that label** (PMOD0 P9, PMOD1 J16). Seen from the top, every header
has its 3V3 pair at the left end, then GND; the outer row (board edge) holds
the even pins, the inner row the odd ones:

| Header (top side, from the right) | Outer row, left to right | Inner row, left to right |
|---|---|---|
| PMOD0, rightmost (by the audio jack) | 3V3, GND, T9, P8, T7, P6 | 3V3, GND, P9, T8, R8, T6 |
| PMOD1, second | 3V3, GND, J16, M15, R11, P11 | 3V3, GND, J14, M14, T12, T11 |

Confirmed on the board with the pin finder (`firmware/fpga-bridge-v3/`):
every signal pin of both headers gave its own blink count.

Watch out: F10, F14 and F16 each serve two Dock functions (USB/Ethernet
reset, camera I2C/Ethernet MDIO). This project uses neither, but the pins
are not free.

### Facts from the manuals

- **Hot socket:** the GW2A's IOs are specified for hot socketing, with at
  most 150 µA leakage when driven while the FPGA is unpowered (DS102,
  table 4-4). An unpowered FPGA therefore does not load the lines wired to
  it.
- **Updates:** the core board boots from its SPI flash (MSPI). The GW2A
  supports **MULTI BOOT** (several images in the flash, switched by
  RECONFIG_N) and **remote upgrade**: user logic writes a new image to the
  flash, then pulses RECONFIG_N (UG290). RECONFIG_N is B10, net RECFG on
  the Dock (a key in the 3714 net list).
- **Power path** (Dock schematic): both Type-C ports' VBUS go straight to
  the Dock's 5 V rail; the DC jack feeds an EUP3458 buck whose output joins
  through a DSK24 Schottky diode. Use one USB port at a time.
- **Dock 3714** (2026, the user's board) changed the DVI output and swapped
  SW0 and KEY4 (their FPGA pins, per the revision note); the PMODs are the
  same as 3710–3713. The station display uses the keys on T3, T2 and
  D7; with the DIP switches as shipped the core boots and takes JTAG
  loads.
- **Size:** Dock 95 × 73 mm, four M2.5 holes on an 87 × 65 mm grid. Core
  board 67.6 × 30.0 mm.

## Still to confirm on the board

- **Q5:** the Dock's current draw at 7.5 V with the unused parts idle
  (Ethernet PHY, USB PHY, HDMI). The core alone is ≤ 0.5 A at 5 V.

## Toolchains

- **Open source:** Yosys (`synth_gowin`) + nextpnr-himbaechel + Apicula
  (`gowin_pack`) support the GW2A-LV18PG256C8/I7.
  [openFPGALoader](https://trabucayre.github.io/openFPGALoader/) knows the board
  as `tangprimer20k` (SRAM and flash).
- **Gowin EDA Education edition:** free, no license, supports the GW2A-18
  ([Sipeed install page](https://en.wiki.sipeed.com/hardware/en/tang/common-doc/install-the-ide.html)).
  It brings Gowin's IP: the DDR3 controller, FFT. Fewer IP cores than the
  Standard edition.

## Settings for this project

See `../wiring.md` for the pins this project uses.
