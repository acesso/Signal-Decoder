# Bridge v3 reference documents

The vendor PDFs are kept here locally and are **not committed** (`.gitignore`;
about 30 MB, vendor copyright). This index says what each one is for, where it
came from, and what is still missing. To fetch them again, use the sources
below. The Sipeed mirror is a JSON file server: a file's URL is
`https://dl.sipeed.com/fileList/<path, URL-encoded>`.

## Have (downloaded 2026-11-28)

| File | What it settles | Source |
|---|---|---|
| `Tang_Primer_20K_Dock-3713_Schematics.pdf` | Dock 3710–3713: PMOD headers (J14, J12, J5, J6), power (DC jack → EUP3458 buck → 5 V), buttons, DIP, LEDs | Sipeed `TANG/Primer_20K/02_Schematic/` |
| `Tang_Primer_20K_Dock_3714_Schematics.pdf` | Dock 3714 (2026): DVI changes, SW0/KEY4 swapped; PMODs unchanged | same |
| `Tang_Primer_20K_SOM-3961_Schematic.pdf` | core board: each gold-finger net with its bank (`3/IOR29B/R8`), bank supplies (2 and 3 fixed 3.3 V, 0/1/7 3.3 V by default), flash, oscillator | same |
| `Sipeed_Tang_Primer_20K_Datasheet_V1.0.pdf` | core board summary, 5 V 0.5 A, size | Sipeed `01_Specification/` |
| `Tang_Primer_20K_Dock_3713-Dimensions.pdf` | Dock 95 × 73 mm, M2.5 holes on 87 × 65 mm | Sipeed `08_Dimensions/Dock/` |
| `Tang_Primer_20K_3690-Dimensions.pdf` | core board outline | Sipeed `08_Dimensions/CoreModule/` |
| `DS102-2.3.3E_…Data_Sheet.pdf` | GW2A electrical: IO standards, **hot socket** (≤150 µA leakage), POR, timing | Sipeed mirror `07_Chip_manual/EN/` (Gowin's current is 2.7.8E) |
| `UG110-1.5E_GW2A-18_Pinout.pdf` / `.xlsx` | every BGA256 pin: bank, function, GCLK, PLL inputs, differential pairs | same (Gowin's current is 1.7.3E) |
| `UG111-1.8E_…Package_Pinout_User_Guide.pdf` | package views, bank layout | same |
| `UG206-1.8.3E_…Schematic_Manual.pdf` | power, configuration pins, MODE straps | same |
| `UG290-2.3E_…Programming_and_Configuration_Guide.pdf` | MSPI boot from the external flash, **MULTI BOOT**, **remote upgrade** (write the flash from user logic, then pulse RECONFIG_N) | Sipeed `General Guide/` |
| `UG289-1.9.2E_Gowin_Programmable_IO_User_Guide.pdf` | IO buffers, drive, pull modes, IDDR/IDES (I2S sampling) | same |
| `UG286-1.9.1E_Gowin_Clock_User_Guide.pdf` | rPLL, global clocks (GCLK pins) | same |
| `TN662-1.1E_…DDR2_DDR3_Hardware_Design_Reference_Manual.pdf` | DDR3 hardware (the core board already does this) | same |
| `SUG100-2.6E_Gowin_Software_User_Guide.pdf` | Gowin EDA, including `gw_sh` (scripted builds) | same |
| `SUG918-1.3E_…Quick_Start_Guide.pdf`, `SUG550` (synthesis), `SUG935` (physical constraints), `SUG940` (timing constraints), `SUG949` (HDL coding), `SUG284` (IP core generator) | the toolchain | same |
| `SN74LVC1G157B.pdf` (TI, SLVSMU7) | the I/Q selector U1–U3: pinout (1 B, 2 GND, 3 A, 4 Y, 5 VCC, 6 A/B), function table, Ioff, 3.3 V specs, package markings | `ti.com/lit/gpn/SN74LVC1G157B` |
| `WM8782.pdf` (v4.8) | the I/Q ADC: I2S master timing, formats, rates | `statics.cirrus.com/pubs/proDatasheet/WM8782_v4.8.pdf` |
| `FT4_FT8_QEX.pdf` | FT8/FT4 protocol (Franke, Somerville, Taylor, QEX 2020) | `wsjt.sourceforge.io/FT4_FT8_QEX.pdf` |

## Copied from the Gowin Standard install (V1.9.12.04, 2026-11-28)

The Standard edition in `~/gowin` cannot build here (no license) and can
be removed; these came out of it first:

| File | What it settles |
|---|---|
| `UG285-1.4E_Gowin_BSRAM_SSRAM_User_Guide.pdf` | block RAM modes and widths, the tight resource |
| `UG287-1.4E_Gowin_Digital_Signal_Processing_DSP_User_Guide.pdf` | multipliers, pre-adders, MAC chains (filters, FFT) |
| `SUG100-4.4.7E_Gowin_Software_User_Guide.pdf` | newer software guide, `gw_sh` commands |
| `gowin-ip/` (HTML) | the CIC, FIR and DDS IP guides, which the Education edition lacks; reference for writing our own |

The Education edition in `~/gowin-edu` (V1.9.11.03, what we build with)
carries its own manuals in `IDE/doc/EN/` and the DDR3, FFT and DDS_II IP
guides in `IDE/ipcore/<IP>/doc/`.

## Missing

| Document | Why | How to get it |
|---|---|---|
| DS102 2.7.8E, UG110 1.7.3E | newer revisions of the two above | Gowin login (free account) |
| Mode references beyond FT8/FT4 | WSPR, JT65/JT9, FST4, Q65 (WSJT-X docs and source); PSK31, MFSK, Olivia, Thor, Hell (fldigi source); RTTY/CCIR476 (ITU-R M.476); signal features for detection (sigidwiki.com) | public; collected per mode when its step starts |

Gowin's own document database (`gowinsemi.com/en/document/main/database/1826/`)
needs a free account for every download.
