# Bridge v3: wiring (draft 7, 2026-12-03)

How the Tang Primer 20K Dock joins the v2 station. The Dock is here and its
header pins are confirmed on the board (section 10); nothing else is built.
v2's wiring is `hardware/bridge-s3/wiring.md` (its section 10 is current);
the Dock's pins are in `modules/tang-primer-20k.md`. Items marked
**[check]** are still open.

**Pin names:** a Dock pin is named by its header and the label printed
beside it on the Dock's **bottom silkscreen**, which is the FPGA pin:
**PMOD0 P9**, **PMOD1 J16**, **PMOD0 GND**. (The schematic calls PMOD0 `J14`
and PMOD1 `J12` and numbers their pins 1–12; `modules/tang-primer-20k.md`
maps one to the other. PMOD1's `J14` label is an FPGA pin, not the header.)

**The drawing:** `layout/wiring.html` (open it locally): every wire pin to
pin, the Dock headers from the top, the S3 pins, the power lead, the wire
list with suggested Dupont colours, the parts and the checks.

**Draft 6 (operator, 2026-12-02): no selector.** The WM8782 goes straight
to the FPGA, and the S3 takes its I/Q only from the FPGA. There is no
fallback path: with the FPGA off, loading, or running a broken design, the
S3 has no I/Q. Going back to v2 means rewiring by hand. The PCM1808 and
PCM5102 stay on the S3, untouched: the audio fallback and A/B tests, TX, CAT
and every control.

**Draft 7 (operator, 2026-12-03): the floor −1 layout.** H_SPI and H_IQ are
right-angle headers in one line along the board edge by the S3's antenna
end, and their pin orders are set so that no floor −1 wire crosses another.
The clock buffer adapter comes off floor −1, and the oscillator moves beside
the TPS7A4701. The Nokia status LCD stays, next to the Dock's TFT (section
4a). The board drawing is
`hardware/bridge-s3/layout/board-render.html` (draft 7).

## The principle

- **The WM8782 feeds the FPGA only** (cable A). Its old wires to the S3's
  GPIO 4, 5, 6 are cut.
- **The FPGA feeds the S3** (cable B) on those same pins, through 330 Ω.
  At first that is a copy of the WM8782's stream, re-timed; later it can be
  a cleaner one on the same lines (DC removed, I/Q corrected, a zoomed
  channel). The S3 stays an I2S slave, so its firmware and the web app's
  I/Q work unchanged.
- **Every FPGA design must pass the I/Q through**, from its first clock
  after the PLL locks. The `bridge` design does.
- **An SPI link** carries the FPGA's results to the S3 and its settings back.

```text
  floor −1 (S3 board)                                       new floor (Dock)

  WM8782 B / LR / D ── H_IQ 7/6/5 ── cable A ───────────────► PMOD0 T7 / P8 / P6
  GPIO4 / 5 / 6 ◄── 330 Ω ── H_IQ 3/2/1 ◄── cable B ────────── PMOD0 R8 / T8 / T6

  GPIO38 / 39 / 3 ── (39 via 330 Ω) ── SPI cable ───────────► PMOD1 P11 / R11 / M15
  GPIO40 ◄── 330 Ω ─────────────────── SPI cable ──────────── PMOD1 J16

  power: LM2596 7.5 V ── own wire ─────────────────────────────► Dock DC jack (6–12 V)
```

## 1. Why there is no selector

Draft 4 had three 74LVC1G157 multiplexers on floor −1, switching the S3
between the WM8782 and the FPGA on a select line. The parts on hand failed:

- **v2's bag** sold as "74LVC1G157" held `C14`-marked parts. The first one
  raised the board's current from 49 to 60–71 mA and was cut out of the
  circuit (`hardware/bridge-s3/pre-solder-review.md`).
- **Bench result, 2026-12-02:** a chip from that strip (6-lead SC-70,
  marked `C14R`), on a 1 kΩ-limited 3.29 V rail, fails as a '157 (Y stuck
  low, the rail pulled down to 0.94–1.0 V, 2.3 mA) and as the '1G14-type
  inverter v2 assumed (the rail at 0.65–1.1 V, 2.2–2.6 mA, Y not a clean
  logic level). It behaves like a diode load, not a CMOS gate. The strip is
  not used for anything.

If a selector comes back, buy SN74LVC1G157DBVR or 74LVC1G157GW,125
(marked `YP`) from a distributor and bench-test each chip first.

## 2. The I/Q cables and H_IQ

The cables land on H_IQ, a 1 × 7 right-angle (90°) male header at the edge
of floor −1, in line after H_SPI (section 7). Dupont wires,
female on H_IQ and male into the Dock's PMOD sockets (female, confirmed
on the board).

| H_IQ pin | Net | On floor −1 | Dock |
|---|---|---|---|
| 1 | FROM_DATA | R4 330 Ω → S3 GPIO6 | PMOD0 T6 |
| 2 | FROM_LRCK | R3 330 Ω → S3 GPIO5 | PMOD0 T8 |
| 3 | FROM_BCLK | R2 330 Ω → S3 GPIO4 | PMOD0 R8 |
| 4 | GND (both cables) | ground bus | PMOD0 GND, outer row |
| 5 | TO_DATA | WM8782 `D` | PMOD0 P6 |
| 6 | TO_LRCK | WM8782 `LR` | PMOD0 P8 |
| 7 | TO_BCLK | WM8782 `B` | PMOD0 T7 (a global clock input) |

The order fits the floor −1 layout: from the board edge, the FROM wires
run under the S3 to GPIO 6, 5, 4 and the TO wires out to the WM8782's `D`,
`LR`, `B`, and no wire crosses another. The one ground sits between the two
directions, next to FROM_BCLK, and serves both I/Q cables: they run
together, and H_SPI's ground is in the same bundle. Three grounds would add
pins, not a better return.

- **The v2 wires** from the WM8782 to GPIO 4, 5, 6 are cut. The WM8782's
  `B`, `LR`, `D` go to H_IQ 7, 6, 5; the S3's side comes from H_IQ 3, 2, 1
  through R2–R4.
- **R2–R4 sit at H_IQ,** where the cable arrives: the long run is on the
  FPGA's side, the short wire from the resistor to the S3 pin.
- **PMOD0 is the rightmost 2 × 6 header** on the Dock's top side (under the
  `GPIO` FPC label, by the 3.5 mm audio jack). Seen from the top, the 3V3
  pair is at the left end, then the GND pair:

  | Row | Left to right |
  |---|---|
  | outer (board edge) | 3V3, GND, **T9**, **P8**, **T7**, **P6** |
  | inner | 3V3, GND, **P9**, **T8**, **R8**, **T6** |

  The inputs from the WM8782 are on the outer row (P8, T7, P6), the outputs
  to the S3 on the inner row (T8, R8, T6). P9 is spare. T9 drives the Dock's
  WS2812 RGB LED and stays free; the 3V3 pins stay unconnected. Confirmed
  with the pin finder (section 10).
- **Levels:** the WM8782 module's digital side is 3.3 V (its own
  regulator), as is the S3. All of PMOD0 is in the FPGA's bank 3, fixed at
  3.3 V on the core board. No level shifter.
- **Clocking in the FPGA:** the WM8782's bit clock lands on T7, a global
  clock input. The `bridge` design samples all three lines with its own
  108 MHz clock instead, which works on any pin.
- **What the FPGA sends:** at first, a copy of the WM8782's stream,
  re-timed by its clock (37 ns late; the S3 cannot tell the difference).
- **With the FPGA not running,** the S3's GPIO 4–6 see no clock: the S3's
  I/Q simply stops. Its firmware should say so (no I/Q frames) rather than
  stall, and can enable its internal pull-downs on those pins so they do
  not float.

## 3. Protection resistors

A board that is unpowered usually has its inputs clamped to its supply by
protection diodes, and a powered board driving into it pushes current
through them:

| Powered | Unpowered | Lines | Covered by |
|---|---|---|---|
| WM8782, S3 | FPGA | TO_* (WM8782 → FPGA), SPI SCLK/MOSI/CS | the GW2A's hot-socket specification: at most 150 µA leakage (DS102, table 4-4) |
| FPGA (Dock on USB, station off) | S3 | FROM_* (FPGA → GPIO 4, 5, 6), MISO, and MOSI once the link reads both ways (section 4a) | **330 Ω in series** on floor −1: R2–R4, R1 (GPIO40), R5 (GPIO39). The S3 has no hot-socket protection |

- **The cost:** 330 Ω into the S3's input and the short wire (about 10 pF)
  gives an edge of a few nanoseconds, against the bit clock's 81 ns
  half-period and SPI's 50 ns at 10 MHz. They also damp ringing on the
  cable.
- **Normal use powers everything together:** the Dock, the S3 (via the
  7805) and the WM8782 (via the TPS7A4701) all hang off the LM2596's 7.5 V.
- **Bench habit, still worth keeping:** when the Dock runs from USB with the
  station off, unplug the cables at the Dock.

## 3a. Resistors and their colour bands

All 1/4 W metal film, 1 %, five bands (digit, digit, digit, multiplier,
tolerance). All five are the same value:

| Ref | Value | Bands | Where |
|---|---|---|---|
| R1 | 330 Ω | orange · orange · black · black · brown | MISO, H_SPI pin 2 to GPIO40 |
| R2, R3, R4 | 330 Ω | orange · orange · black · black · brown | H_IQ 3, 2, 1 to GPIO 4, 5, 6 |
| R5 | 330 Ω | orange · orange · black · black · brown | MOSI, GPIO39 to H_SPI pin 3 |

## 4. The SPI link

| Signal | S3 pin | Direction | Series | Dock |
|---|---|---|---|---|
| SCLK | GPIO38 | S3 → FPGA | — | PMOD1 P11 (bank 2) |
| MOSI | GPIO39 | S3 → FPGA (both ways later) | R5 330 Ω on floor −1 | PMOD1 R11 (bank 2) |
| CS | GPIO3 | S3 → FPGA | — | PMOD1 M15 (bank 1) |
| MISO | GPIO40 | FPGA → S3 | R1 330 Ω on floor −1 | PMOD1 J16 (bank 0) |
| GND | S3 GND | — | | PMOD1 GND (either) |

The cable lands on H_SPI, a 1 × 5 right-angle (90°) male header at the edge
of floor −1, just before H_IQ: 1 GND, 2 MISO (through R1), 3 MOSI (through
R5), 4 SCLK, 5 CS. In that order the four signal wires run under the S3
without crossing: MISO, MOSI and SCLK to GPIO 40, 39, 38 on its J3 header,
CS last, to GPIO3 on its other header. Pin 1 is also where the ground bus
from H_IQ's ground meets the wire to J3's GND (sections 6 and 7). GPIO40
and 39 sit beside the status LCD's GND and VCC pads on J3: take those wires
from the pins' own joints and check for bridges.

- **PMOD1 is the header second from the right**, beside PMOD0. The four
  signals are on its outer row: 3V3, GND, **J16**, **M15**, **R11**, **P11**
  (left to right, seen from the top). The inner row (3V3, GND, J14, M14,
  T12, T11) is spare. Banks 0 and 1 are 3.3 V by default on the core board
  (R5/R9 set them), bank 2 is fixed at 3.3 V.

- **The pins:** GPIO38, 39, 40 and 3 are the S3's last free pins (operator:
  fine to use them). All others are taken or reserved: tuner 12/13,
  frequency module 47/21, strapping 0/45/46, PSRAM 35–37, USB 19/20.
  GPIO3 is a strapping pin only for the JTAG source, which this board does
  not use, so it is safe as an output.
- **Strapping caution:** GPIO45 and GPIO46 stay unused. If the FPGA drove
  them during the S3's reset, it could change the S3's flash voltage (45) or
  boot mode (46).
- **No interrupt line:** the S3 polls the FPGA (a status read every 50 ms).
- **Rates:** FT8/FT4 decodes are a few KB per window. Waterfall rows at
  4096 bins × 1 byte × 25 rows/s are 100 KB/s. An FPGA update is 1–2 MB
  once. At 10 MHz (1.25 MB/s) everything fits.
- **The S3 checks a fixed ID register** before trusting anything it reads,
  so an absent or rebooting FPGA reads as "not there", not as data.
- **Never join the two 3.3 V rails:** PMOD0's and PMOD1's `3V3` pins stay
  unconnected; only signals and ground cross to floor −1. (A part on the
  Dock's own side, like the display on PMOD3, may use its header's `3V3`.)

## 4a. Later: a wider link (not wired)

Both displays stay (the plan's decision 13): the Nokia LCD on the S3 shows
the S3's status and works with the FPGA down; the 320 × 240 TFT on the
Dock's PMOD3 (section 9) shows the FPGA's view. With the Nokia on its six
pins (**GPIO 43, 44, 1, 2, 42, 41**), the S3 has no free pin, so the link
runs **dual SPI** for now.

**Quad SPI, if it is ever needed,** frees two of the LCD's pins: the LCD's
SCE tied to its GND pad (it is alone on its lines) and its RST from
10 kΩ to VCC and 100 nF to GND (a reset at power-up; the firmware
re-initialises it by command). Its backlight stays on GPIO43, which also
carries the S3's boot log, so 43 and 44 stay off the link.

| Future line | S3 | Dock | Series |
|---|---|---|---|
| Data 2 (quad SPI) | GPIO41 (was LCD SCE) | PMOD1 T11 | 330 Ω (both ways) |
| Data 3 (quad SPI) | GPIO42 (was LCD RST) | PMOD1 T12 | 330 Ω (both ways) |
| Data ready (FPGA → S3, ends the polling), optional | GPIO48 (gives up the board's RGB LED) | PMOD1 M14 | 330 Ω |

- **Rates:** dual SPI (MOSI and MISO both carry read data) doubles today's
  1.25 MB/s with no new wire, which is what R5 is for. An FPGA sampling
  clock above 108 MHz allows 20 MHz SCLK, doubling it again. Quad SPI at
  20 MHz would be about 10 MB/s, far past what the S3's Wi-Fi can pass on.
- **It needs a floor −1 layout rework:** the wires from GPIO 41 and 42
  would cross the MISO wire, and H_SPI would grow to seven pins (GND, D3,
  D2, MISO, MOSI, SCLK, CS) to stay free of crossings, pushing H_IQ toward
  the WM8782's analog input. Plan it when a need appears, not before.
- **The cable** then becomes one 2 × 6 ribbon into PMOD1, both rows used.

## 5. Power

| Rail | Source | Feeds |
|---|---|---|
| +7.5 V | the main board's LM2596 output, on its **own wire** from the power zone (not daisy-chained through floor −1) | Dock DC jack (6–12 V) |
| GND | the same cable, to the stack's star point | Dock |

- **The Dock regulates its own 5 V and 3.3 V.** The core takes at most
  0.5 A at 5 V; the Dock adds its idle parts (Ethernet and USB PHYs, BL702).
  Estimate: 0.4–0.7 A at 7.5 V. **[check]** measure on the bench.
- **The LM2596 budget:** today it carries the LM7805 lane (about 0.4 A) and
  the TPS7A4701 (about 0.05 A). Adding the Dock makes about 1.1 A, within an
  LM2596 module's 2–3 A. **[check]** its temperature after an hour.
- **On the bench, USB only:** plug the **USB-JTAG** Type-C, not USB-OTG
  (that one belongs to the FPGA's own USB PHY; its DEVICE/HOST switch only
  sets the PHY's role). Both ports' VBUS join the Dock's 5 V directly, with
  no diode, and the DC jack's regulator joins it through a Schottky diode
  (Dock schematic). So never two USB cables to one computer, and no
  computer on USB while the station powers the Dock through the DC jack,
  beyond a short JTAG session with the notebook on battery: USB would end up
  feeding the Dock, and the computer's ground would join the radio's.
- **Noise:** the Dock's switching regulator draws pulsed current. Its own
  wire from the LM2596 keeps those pulses off floor −1's 7.5 V, which feeds
  the TPS7A4701 (the I/Q supply). The TPS7A47's ripple rejection is the
  second line.

## 6. Ground and cables

- **Three cables run together** (I/Q, SPI, power), so the loop between
  their grounds stays small. The to-FPGA and from-FPGA I2S
  lines can share one 2 × 6 ribbon into PMOD0, which already has both rows
  and two grounds.
- **Cable:** short (10–15 cm). The 12 Dupont wires run as one bundle,
  with the two grounds (H_SPI 1, H_IQ 4) inside it, near the clocks (both
  BCLKs and SCLK). Twist or tie the bundle so it stays tight.
- **The Dock's mounting holes** stay isolated from metal spacers, unless the
  stack's spacers are all at ground already. **[check]** how floor −1 is
  mounted today.
- **On floor −1** the two header grounds (H_SPI 1, H_IQ 4) share
  a bus on the top face, which runs from H_SPI 1 to the S3's J3 GND.
- **The analog stage** (I/Q jack, WM8782, TPS7A4701) keeps its single
  return to the star. The new cables return through the S3 side, as the
  data header does now.

## 7. Placement (to settle when the board is here)

- **Floor −1 (draft 7, `hardware/bridge-s3/layout/board-render.html`):**
  - H_SPI then H_IQ, one line of 12 right-angle pins along the board edge by
    the S3's antenna end, pins pointing out. That edge faces the Dock.
  - R1–R5 lie flat beside their pins, under the S3's antenna end.
  - Each floor −1 wire takes the colour of the Dupont wire on its header
    pin (gray where the Dupont wire is white): H_SPI MISO orange, MOSI
    green, SCLK yellow, CS blue; H_IQ FROM DATA violet, FROM LRCK gray,
    FROM BCLK orange, TO DATA blue, TO LRCK green, TO BCLK yellow. The LCD
    lines get one colour each, its VCC red.
  - A ground bus on the top face joins H_SPI 1 and H_IQ 4; H_SPI 1
    runs on to the S3's J3 GND at the antenna end.
  - The Nokia LCD stays on its edge pads; its VCC wire runs on the top
    face past J3's antenna end and down beside R1–R5, then drops to the
    bottom below the new wires to the S3's second 3V3.
  - The clock buffer adapter comes off. The oscillator
    moves beside the TPS7A4701, turned 180°, its VCC by the LP5907's OUT; its
    clock reaches the WM8782, GPIO7 and the PCM1808 over the audio wires on
    the top face.

- **A new floor for the Dock** (the operator's preference), under floor −1
  or beside the stack. The Dock is 95 × 73 mm with four M2.5 holes on an
  87 × 65 mm grid; the core board stands about 1 cm above it in its socket.
- **Reachable from outside, for development:** the USB-JTAG Type-C (bitstream
  loads and the serial console at the bench), the DC jack.
- **Heat:** the FPGA and the Dock's regulators take 2–4 W together. Leave
  air above the core board.
- **Keep the Dock's regulator and the FPGA away from** the I/Q jack and the
  WM8782.

## 8. Dock settings

- **Dock revision 3714** (the silkscreen). Leave the DIP switches as
  shipped: the core boots and takes JTAG loads with them. The station
  display reads the keys S0–S3 (T10, T3, T2, D7); the switches are not used.
- **FPC connectors:** the mic array FPC shares PMOD0's pins and the camera
  FPC shares PMOD1's. Both stay empty.
- **Unused:** HDMI, Ethernet, user USB, RGB LCD, touch, the headphone jack.
  The design leaves their pins idle (outputs off), apart from the PMODs
  above.

## 9. Spare PMOD pins (reserved, not wired)

| Header | Pins | Reserved for |
|---|---|---|
| PMOD0 | T9 | not usable: drives the Dock's WS2812 LED |
| PMOD0 | P9 (inner row) | spare (was the selector line) |
| PMOD1 | J14, M14, T12, T11 (inner row) | the wider link (section 4a) |
| PMOD3 | B11, D11, N7, N8, A11, N6 (N9, L9 spare) | the station's display: a 320 × 240 SPI TFT (ST7789, the module FH1 uses), from its 9-pin header: GND → `GND`, VCC → `3V3`, SCL → **B11**, SDA → **D11**, RST → **N7**, DC → **N8**, CS → **A11**, BL → **N6**, SDA-O unconnected (the module answers no reads). The Dock's `3V3` pins come from a small LDO behind a 300 mA fuse and a Schottky diode (Dock schematic): the module, backlight included, should draw well under 100 mA; measure it when it first lights |
| PMOD2 | E15, A15, A14, C12, D14, B14, B13, B12 | a second ADC's I2S and its master clock; optional add-ons (see the plan) |

## 10. First power-up checks (when the board arrives)

1. **Done (2026-11-29):** the Dock alone on the notebook's USB-JTAG port,
   no cables: the FPGA answers on JTAG (GW2A-18C, ID `0x0000081B`). Loading
   needs the JTAG side freed from Linux's serial driver
   (`firmware/fpga-bridge-v3/README.md`).
2. **Done (2026-11-29):** the pin finder. Every PMOD0 and PMOD1 signal pin
   blinked its own count, probed against the header's GND, and T9
   stayed dark: the pin map in this file is right.
3. The Dock on the 7.5 V lane, alone: current draw and the LM2596's
   temperature.
4. **A v2 baseline, before the rework:** the web app's noise floor, spurs
   and an evening of decodes, saved. There is no direct path afterwards to
   compare against.
5. **Floor −1 rework, Dock cables off:** the v2 wires cut, H_IQ, H_SPI and
   R1–R5 fitted. With a meter: WM8782 `B`/`LR`/`D` to H_IQ 7/6/5 (0 Ω),
   H_IQ 3/2/1 to GPIO 4/5/6 (330 Ω), H_SPI 2/3 to GPIO 40/39 (330 Ω),
   H_SPI 4/5 to GPIO 38/3 (0 Ω), no shorts between neighbours. The clock
   still reaches the WM8782, GPIO7 and the PCM1808 (the audio works on v2
   firmware).
6. **Cables fitted, the `bridge` design in the FPGA's flash:** the station
   powers up and the S3's I/Q appears within about a second. Then it matches
   the baseline: no drops, the same noise floor and spurs, the same decodes.
7. (Dropped: no SD card on the Tang, `doc/plans/bridge-v3/PLAN.md`,
   decision 19.)
8. **Done (2026-12-05):** SPI: the S3 reads the ID register and a counter at 1, 5 and 10 MHz
   (`POST /fpga-link-test`, 2000 rounds each of ID, VERSION, FRAMES and a SCRATCH
   write and read-back): no errors at 1, 4, 5, 10 and 13.3 MHz; 20 MHz fails, past
   what the FPGA's 108 MHz oversampling allows. The link runs at 4 MHz.
