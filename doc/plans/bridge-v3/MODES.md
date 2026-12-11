# Bridge v3: continuous monitoring, automatic detection, every mode

Part of `PLAN.md`. The modes are now split across a few FPGA designs the
operator switches between (`MODE-DESIGNS.md`); the engines and the catalogue
below are their building blocks. The operator's requirement (2026-11-15): decode every
mode we can, including ones nobody uses on the band right now, with an
**automatic detection mode for continuous monitoring**. Nobody picks a
mode or a frequency: the bridge watches the whole span all the time, finds
each signal, works out what it is, and decodes it if it can.

## The loop

```text
 I/Q 96 kHz ─► channelizer ─► spectrogram ─► 1 DETECT ─► 2 MEASURE ─► 3 CLASSIFY ─► 4 DECODE ─► results
                (FPGA)          (FPGA)        (FPGA)       (FPGA)        (S3)          (FPGA+S3)
                                                                          │
                                         unknown signals are logged too ◄─┘
```

1. **Detect** (FPGA). For every frequency bin, track the noise floor
   (a running median) and flag bins that stand above it. Neighbouring flagged
   bins, over time, form a **signal**: start and end time, centre
   frequency, bandwidth, peak level, SNR.
2. **Measure** (FPGA). For each signal, compute the features that tell
   modes apart:
   - **occupied bandwidth;**
   - **tones:** how many distinct tones, and their spacing (a fine spectrum
     of the signal's channel);
   - **symbol rate:** a line at the baud rate in the spectrum of the
     envelope, of the instantaneous frequency, or of the squared signal,
     depending on the modulation family;
   - **envelope:** constant (FSK, MSK), on/off (CW, Hell), varying (PSK,
     OFDM, voice);
   - **timing:** when transmissions start against UTC (FT8 on the 15 s
     marks, FT4 on 7.5 s, WSPR on even minutes, JT65/JT9 on minutes) and how
     long they last;
   - **sync patterns:** correlation against each mode's known sync (the
     Costas arrays of FT8/FT4/JS8, JT65's pseudo-random sync, SSTV's 1200 Hz
     pulses). A sync match identifies the mode almost certainly.
3. **Classify** (S3). A rule table maps features to a mode, with a
   confidence. It runs on the S3 because it is small, changes often, and
   should be updatable without rebuilding the FPGA (a JSON table, updated
   like the web page).
4. **Decode.** The signal goes to its mode's decoder (below). A signal no
   rule matches is still reported, with its features: *"7.0412 MHz, 250 Hz
   wide, 2 tones 170 Hz apart, 45.45 baud: probably RTTY"* or *"unknown:
   1.1 kHz wide, constant envelope, OFDM-like"*. That log also shows which
   decoder is worth adding next.

The synchronized modes (FT8, FT4, JS8, WSPR, JT65, JT9, FST4, Q65) do not
wait for detection. Their decoders search the whole span in every slot
anyway, which finds weaker signals than detection would. Detection mainly
drives the free-running modes (CW, RTTY, PSK, MFSK, Olivia...) and the
"what is this?" log.

## Fitting every mode into one FPGA: shared engines

The GW2A-18 has 20,736 LUT4. One hardware decoder per mode would not fit.
Instead, a few **generic engines** are time-shared across all signals, set
up per mode by parameters:

| Engine (FPGA) | Does | Serves |
|---|---|---|
| Channelizer | one narrow channel per signal, at any frequency in the span | everything |
| FSK symbol engine | tone energies per symbol (an FFT per symbol, with spacing and rate as parameters) | FT8, FT4, JS8, WSPR, FST4, JT65, JT9, Q65, MFSK, Olivia, Contestia, Thor, DominoEX, RTTY, CCIR476 |
| PSK engine | carrier and symbol tracking, soft bits | PSK31/63/125, QPSK variants |
| Envelope engine | key on/off timings, pulse widths | CW, Hellschreiber |
| FM engine | instantaneous frequency | SSTV, packet/APRS (AFSK), fax |
| LDPC decoder | (174,91), the busiest FEC | FT8, FT4, JS8, FST4 |
| Sync correlator | known sync patterns over frequency and time | FT8, FT4, JS8, JT65, FST4, Q65; also used for detection |

Whatever is light and per message runs on the S3:
- the other FEC decoders: WSPR's convolutional code, JT65's Reed-Solomon,
  Q65's code, Olivia's Walsh code, Viterbi for MFSK and PSK;
- unpacking messages, Morse timing, Baudot and Varicode, the SSTV picture
  assembly.

They run once per message or per minute, so the S3 copes.

**Where engines run out:** if the LUTs cannot hold every engine at once,
the rarer ones are dropped from the FPGA and their channel goes to the web
app instead (next section). That is decided by measurement, mode by mode.

## Channel on demand: the web app's decoders still count

The web app already decodes FT8/FT4, CW, RTTY, MFSK (with CCIR476/NAVTEX),
SSTV, and the Mercury modem. For any mode the bridge does not decode itself,
the FPGA can hand the web app **one narrow channel** (12 kHz audio at any
frequency in the span, the web app's usual input), through the S3. Every
mode the web app knows is then also covered for detected signals, without
the full 96 kHz stream.

## Mode catalogue

Features as published by each mode's specification or reference software.
"Detect only" means the bridge reports the signal and names the mode, but
does not decode it (proprietary, or out of reach).

| Mode | Modulation | Bandwidth | Rate | Timing | Sync | Decode |
|---|---|---|---|---|---|---|
| FT8 | 8-GFSK, 6.25 Hz | 50 Hz | 6.25 Bd | 15 s slots | Costas 7×7, ×3 | FPGA (LDPC) |
| FT4 | 4-GFSK, 20.8 Hz | 83 Hz | 20.8 Bd | 7.5 s slots | Costas 4×4, ×4 | FPGA (LDPC) |
| JS8 | 8-GFSK (FT8-like) | 50 Hz (normal) | 6.25 Bd; fast/turbo/slow variants | 15 s (normal), 10/6/30 s | own Costas | FPGA (LDPC) |
| WSPR | 4-FSK, 1.46 Hz | 6 Hz | 1.46 Bd | 2 min, even minutes | sync vector | S3 (convolutional, Fano) |
| FST4 / FST4W | 4-GFSK | depends on T/R | depends on T/R | 15 s to 30 min | sync blocks | FPGA (LDPC) |
| JT65 | 65-FSK, 2.7 Hz | 178 Hz | 2.7 Bd | 1 min | pseudo-random sync tone | S3 (Reed-Solomon) |
| JT9 | 9-FSK, 1.74 Hz | 16 Hz | 1.74 Bd | 1 min | sync tone | S3 (convolutional) |
| Q65 | 65-FSK | depends on submode | | 15 s to 5 min | sync tone | S3 (QRA code) |
| MSK144 | MSK | 2.4 kHz | 2 kBd | 15 s, VHF meteor scatter | sync words | FPGA (LDPC); VHF only, low priority |
| CW | on/off keying | < 100 Hz | 5–50 WPM | free | — | FPGA envelope + S3 timing |
| RTTY | 2-FSK, 170 Hz shift | 250 Hz | 45.45 Bd (also 50, 75) | free | start/stop bits | FPGA FSK + S3 Baudot |
| PSK31/63/125 | BPSK (QPSK variants) | 31–125 Hz | 31.25–125 Bd | free | idle phase reversals | FPGA PSK + S3 Varicode/Viterbi |
| MFSK16/32 | 16-FSK | 316–630 Hz | 15.6–31.25 Bd | free | — | FPGA FSK + S3 Viterbi |
| Olivia / Contestia | 8–64 FSK | 125–2000 Hz | varies | free | — | FPGA FSK + S3 Walsh/FEC |
| Thor / DominoEX | IFK+ (incremental FSK) | 170–500 Hz | varies | free | — | FPGA FSK + S3 |
| Hellschreiber | on/off pixels | ~250 Hz | 122.5 Bd | free | — | FPGA envelope + S3 image |
| SSTV | FM 1500–2300 Hz | ~2.5 kHz | line-based | free | 1200 Hz sync, VIS header | FPGA FM + S3/web app picture |
| HF packet / APRS (30 m) | AFSK 300 Bd, 200 Hz shift | ~500 Hz | 300 Bd | free | HDLC flags | FPGA FM + S3 HDLC |
| CCIR476 / AMTOR | 2-FSK 170 Hz | 250 Hz | 100 Bd | free | — | FPGA FSK + S3 (as the web app's) |
| Weather fax | FM 1500–2300 Hz | ~2.5 kHz | lines | free | start tones | FPGA FM + S3/web app |
| PACTOR, VARA, ARDOP | proprietary or adaptive | 0.5–2.4 kHz | adaptive | free | | detect only |
| FreeDV (700D/E, 1600) | OFDM / QPSK | ~1.1–1.25 kHz | | free | pilots | detect only (Codec2 voice; maybe later) |
| SSB, AM voice | analog | 2.4–6 kHz | | free | | detect only (occupancy, band activity) |

## Order of work

1. **Detection and the "what is this?" log** first. It is useful on its own,
   because it shows what the span really holds. It also produces the
   recordings and numbers that every later step tests against.
2. **The synchronized modes:**
   - FT8, FT4, JS8 (shared LDPC);
   - WSPR, JT65, JT9, FST4, Q65 (FSK engine + S3 FEC).
3. **Free-running modes:** CW, RTTY, PSK31, then the MFSK family, then
   Hell, SSTV, packet, fax.
4. **Channel on demand** to the web app, for whatever is not decoded on the
   bridge.

Each step's gate: decode counts at least equal to the reference decoder
(WSJT-X's algorithms via ft8_lib/ft8mon, fldigi's for the free-running modes)
on the same recordings.
