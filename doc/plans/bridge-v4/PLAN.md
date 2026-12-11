# Plan: bridge v4, our own I/Q receiver

Status (2026-12-04): a future plan, for after bridge v3 runs. Nothing is
bought or built. Companion files:

- `doc/plans/bridge-v3/PLAN.md`: the FPGA that this board feeds;
- `doc/plans/bridge-v3/DESIGN.md`: the FPGA design and its resource budget;
- `hardware/bridge-s3/current-hardware-setup.md`: the station and the parts
  on hand.

## Goal

One more 8 × 12 cm double-sided perfboard: an HF receiver that gives the
FPGA its own I/Q at 192 kHz, independent of the uSDX's receiver.

- **The uSDX stays the transmitter.** It keeps TX, K1 audio and CAT. Our
  own exciter (a Si5351 output keyed with the FT8 tones, driving an
  RD16HHF1) would need the only two RD16HHF1 on hand, and those are for
  repairing the MiniPA-70.
- **Why it should receive better than the uSDX:** the same topology (a
  Tayloe mixer), but with better parts, differential from the mixer to
  the ADC, its own quiet supply rails, away from the ATmega, and its own
  band-pass filters.
- **The uSDX's I/Q stays connected** (the WM8782 on floor −1). The FPGA
  takes both streams, so the two receivers can be compared side by side
  on the same band.

## Signal chain

```text
  MiniPA-70 rig port ──┐
                       T/R relay (DPDT, released = straight through)
  uSDX antenna port ───┘
         │ energized (RX):
         ▼
  2-way splitter (FT37-43) ──► uSDX RX
         │
         ▼
  band-pass filter (relay-switched) ─ input transformer ─ SN74CBT3253 (Tayloe)
         │                                                    ▲
         │                                                    │ quadrature LO
         ▼                                                    │
  I± Q± ─ OPA1612 gain ─ THS4552 (differential, anti-alias) ─ PCM1804 ─ I2S ─► FPGA (PMOD2)
                                                              Si5351 CLK0/CLK1
```

| Stage | Part | On hand |
|---|---|---|
| T/R relay | small sealed DPDT signal relay, through-hole | buy |
| Splitter | 2-way hybrid on an FT37-43, 3 dB to each receiver | yes |
| Band-pass filters | 2-pole filters on iron-powder toroids (T37-2, T37-6), C0G capacitors, one relay pair each | toroids and relays: buy |
| Input protection | 1N4148 back to back | yes |
| Input transformer | FT37-43, 0.35 mm enamelled wire | yes |
| Mixer | SN74CBT3253CDR (SOP-16, on an adapter) | yes |
| Local oscillator (LO) | Si5351 module | buy |
| Gain | OPA1612 (SOP-8, on adapters) | yes [check the quantity] |
| ADC driver | THS4552 (TSSOP-16): both channels, I and Q, differential, with the anti-alias low-pass | yes |
| ADC | PCM1804 (SSOP-28), master mode | yes |
| ADC clock | 36.864 MHz active oscillator (192 fS at 192 kHz) | yes, spare: floor −1 uses the 24.576 MHz one |
| Relay drivers | ULN2803A board | yes |

## The XF-LPF stays where it is

The XF-LPF-HF stays inside the MiniPA-70's loop, as today, and keeps
filtering TX. The V4 receiver does not depend on it: its own band-pass
filters do the Tayloe mixer's job, which is rejecting the responses at 3
and 5 times the LO.

- A band-pass filter is also better than a low-pass for receiving. It
  rejects strong signals below the band too, such as AM broadcast.
- Whether the RX path also passes through the XF-LPF (if the LPF sits on
  the antenna side of the MiniPA's T/R relay) is still to check. Either
  way, V4 works the same.
- **Band groups** (draft): 80 m, 40 m, 30–20 m, 17–15 m, 12–10 m. That is
  5 filters for the FT8 bands.

## T/R: keeping TX out of the receiver

V4 sits in the coax between the uSDX and the MiniPA-70.

- **Released (unpowered, or TX):** the relay joins the uSDX straight to the
  MiniPA, exactly as today. The station works with V4 off or removed.
- **Energized (RX):** the MiniPA's rig port goes to the splitter, and from
  there to the uSDX and to V4.
- **Keyed in hardware by `PA_SEND`,** the same signal that keys the
  MiniPA, through the ULN2803A. No processor is involved, so a crashed
  FPGA or S3 cannot leave the receiver on the TX line.
- **Check:** the uSDX's lead time from `PA_SEND` to RF. The relay must
  release before RF appears (a few ms). The 1N4148 clamp is the backstop.
- The FPGA also sees `PA_SEND` and blanks the V4 I/Q during TX.

## Local oscillator

A Si5351 module on V4, on an I2C bus driven by the FPGA.

1. **CLK0 and CLK1 at the receive frequency, 90° apart**, set with the
   phase registers, straight into the 3253's select lines (as the uSDX
   does). This needs an even multisynth divider of at most 127. 80 m only
   works with the VCO run below its specified range, as the uSDX already
   does.
2. **Fallback:** the Si5351 at 4× the receive frequency into the FPGA,
   which divides by 4 into the two select lines. This works on every band,
   with a little extra jitter from the FPGA's IO. It needs a global clock
   pin and two more FPGA pins.
3. **CLK2 is spare:** a weak test tone, injected at the input through an
   attenuator, to measure and correct the I/Q balance (image rejection)
   in the FPGA.

**Reference:** the Si5351A takes a 25 MHz crystal, or a 25 MHz clock on
`XA` (a TCXO module). FT8 cares about drift (1 ppm is 28 Hz on 10 m); a
fixed offset is calibrated out. If the module's reference is a VCXO, tie
its control pin to a fixed, quiet voltage (from the LP5907). A 25 MHz
TCXO on `XA` is the stability upgrade.

### Premium option: AD9959

A 4-channel DDS (500 MHz, 10-bit, 32-bit tuning), the channels
synchronized on the chip.

- **Quadrature at the receive frequency:** two channels 90° apart, with a
  14-bit phase offset that the FPGA can trim during the image-rejection
  calibration. Channel 2 is the test tone, channel 3 spare. 80–10 m is
  well inside its range.
- **About 10–20 dB lower phase noise than the Si5351,** the figure that
  limits a weak signal next to a strong one (reciprocal mixing).
- **Costs:** sine outputs, so one squarer per channel for the 3253 (an
  LT1016 or a biased 74AC14); 0.5–0.7 W of heat, kept away from the
  analog stage; SPI control (about 5 FPGA pins against I2C's 2), which
  needs a new Dock pin map, because PMOD1's spares are wanted for the
  quad SPI link; its 25 MHz reference sets stability, so a TCXO there too.
- **When:** if the Si5351 turns out to be the receiver's limit. On a home
  antenna the band noise usually limits first.

The single-output DDS chips (AD9850, AD9851, AD9954, AD9910) need two
synchronized boards or a 4× clock divided by 4. The AD9850 at 125 MHz
reaches only about 10 MHz that way (4 × 30 MHz is past its Nyquist
limit), and two AD9850 modules share a clock only after rework. The
AD9833 and AD9834 do not reach 10 m. The AD9854 has I and Q outputs but
runs above 1 W.

## ADC: PCM1804 against the WM8782

Both can sample at 192 kHz (the WM8782 module has a 192 kHz DIP setting).
The difference is what each datasheet specifies there:

| | WM8782 (floor −1 today, 96 kHz) | PCM1804 (V4, 192 kHz) |
|---|---|---|
| Filter specified at 192 kHz | no (only THD is given at 192 kHz) | yes |
| Flat passband | 0.4535 fS: ±43.5 kHz at 96 kHz | 0.375 fS: ±72 kHz at 192 kHz (±0.005 dB) |
| −3 dB / −6 dB edge | −6 dB at 0.4892 fS (±47 kHz) | −3 dB at 0.49 fS (±94 kHz) |
| Stopband | from 0.5465 fS, −65 dB | from 0.77 fS, −135 dB |
| **Clean I/Q span** | **about 87 kHz** | **about 144 kHz flat**, up to about 180 kHz with the roll-off |
| Dynamic range / SNR | 100 dB / 98 dB at 96 kHz | 112 dB / 111 dB, also at 192 kHz |
| Input | single-ended, 1.0 V rms | differential, ±2.5 V |
| Clock | 24.576 MHz | 36.864 MHz (192 fS) or 24.576 MHz (128 fS) |

- **The span grows about 1.65×, not 2×.**
- **The bigger gain is the 12 dB of extra dynamic range** and the
  differential input. Those matter most for weak signals next to strong
  ones.
- **Anti-aliasing:** at 192 kHz the PCM1804's stopband starts at 0.77 fS.
  Anything between 96 and 148 kHz from the LO folds back onto the span's
  edges. The THS4552 stage must low-pass near 100 kHz; the Tayloe mixer's
  own capacitors help.
- `OVFL` and `OVFR` (overload flags) go to the FPGA, for an overload
  indication and a later attenuator.

## The FPGA and the S3

- **PMOD2 (J5) is free.** Its 8 signals: PCM1804 `BCK`, `LRCK`, `DATA`;
  I2C `SDA`, `SCL` (Si5351 and the band relays); `OVFL`, `OVFR`;
  `PA_SEND` in.
- **The band relays** run from the same I2C bus, through a GPIO expander
  (MCP23017, or a PCF8574) and the ULN2803A.
- **A second I2S receiver** in the FPGA. The bit clock is 12.288 MHz, so
  the 108 MHz system clock gets about 8.8 samples per bit. The v3 method
  of sampling the lines still works, with less margin.
- **The pass-through's `CONTROL` register** (reserved in v3 for this kind
  of choice) picks what the S3 receives:
  - the uSDX's I/Q at 96 kHz;
  - the V4 I/Q at 192 kHz (1.15 MB/s over Wi-Fi to the web app);
  - or the V4 I/Q decimated to 96 kHz in the FPGA, around any point in
    the span.
- **The FPGA's own decoders take the full 192 kHz.** The channelizer
  doubles (about 60 channels of 3.2 kHz) and the spectrogram load with it.
  The v3 resource budget is already tight in LUTs, so this leans on the
  time-sharing in `doc/plans/bridge-v3/MODES.md`.
- **Frequency:** the S3 writes the receive frequency to an FPGA register,
  and the FPGA sets the Si5351. The TX frequency still goes to the uSDX
  over CAT. The S3 keeps the two in step, and receiving on one frequency
  while transmitting on another comes for free.
- **No new S3 pins.**

## Power

From the 7.5 V lane, with its own quiet rails:

- **5 V analog** (PCM1804 `VCC`, THS4552, the 3253): a second TPS7A4701
  (buy), or the LM7805 with an LC filter (on hand).
- **3.3 V** (PCM1804 `VDD`, Si5351): LP5907 (on hand).

## Board

- **The board:** an 8 × 12 cm double-sided perfboard. Through-hole, except
  the SMD-only chips, which go on SOP, SSOP and TSSOP to DIP adapters.
  [Check] that an SSOP-28 and a TSSOP-16 adapter are among those on hand.
- **RF in and out:** SMA jacks and RG316 (on hand).
- **One side** as a ground plane, as far as perfboard allows.
- **The cable to PMOD2:** short, 8 signals plus ground, the same rules as
  the v3 cables.

## Parts to buy

- The Si5351A module (25 MHz reference), or the AD9959 module for the
  premium option (plus its squarers).
- Iron-powder toroids, T37-2 and T37-6.
- C0G/NP0 capacitors, assorted values, for the band-pass filters.
- Signal relays: 1 DPDT for T/R, plus the band-filter relays.
- An I2C GPIO expander, if no MCP23017 is spare.
- A second TPS7A4701, if the LM7805 rail is not quiet enough.

## Build order

1. Bridge v3 running first, with its pass-through and SPI registers.
2. The Si5351 on the FPGA's I2C. Check the frequency and the quadrature
   with the FPGA (count edges, measure the phase).
3. Mixer, gain, THS4552 and PCM1804 on one band. Use the CLK2 test tone
   to measure the image rejection.
4. The T/R relay and the splitter in the station coax. Compare against the
   uSDX's I/Q on the same band, through the FPGA.
5. Add the band-pass filters and their relays.

## Open questions

- **Placement:** where the board goes in the stack, away from the S3's
  antenna and the FPGA.
- **Who drives the band relays:** the FPGA, or the S3? v3 decided that
  anything switching the station stays on the S3. The band filters only
  switch inside the receiver, but the S3 has no free pins.
- **Splitter or select:** the splitter lets both receivers listen (3 dB
  less each). The alternative is a relay that feeds only one of them.
- **80 m quadrature:** the Si5351 run out of spec, or the FPGA divide-by-4.
- **Band-pass filter groups:** the five groups above, or fewer.
- **The XF-LPF in the RX path:** does the RX signal already pass through
  it inside the MiniPA-70?
