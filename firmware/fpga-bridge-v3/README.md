# Bridge v3 FPGA (Tang Primer 20K)

Gateware for the bridge v3 coprocessor: a Gowin GW2A-LV18PG256C8/I7 on the
Tang Primer 20K Dock. The plan is `doc/plans/bridge-v3/PLAN.md`, the design
`doc/plans/bridge-v3/DESIGN.md`, the wiring `hardware/bridge-v3/wiring.md`.

## Designs

| Design | Top | Constraints | Purpose |
|---|---|---|---|
| `pinfinder` | `rtl/pinfinder_top.v` | `cst/pinfinder.cst` | bench check: each PMOD0/PMOD1 signal pin blinks a count (PMOD0 long pulses, PMOD1 short); confirmed on the board 2026-11-29 |
| `bridge` | `rtl/bridge_top.v` | `cst/bridge.cst` | the band design (kind 1): the full-span monitor, four tracking slots, the FT8 channel, the I/Q ring; `build/cfg_bridge.v` |
| `bandlcd` | `rtl/bridge_top.v` | `cst/bridge.cst` | the band design with the station display in place of the tracking slots (a second design to switch to); `build/cfg_bandlcd.v` |
| `ft8` | `rtl/bridge_top.v` | `cst/bridge.cst` | the ft8 design (kind 2), first step: the band design with the LDPC engine (`rtl/ldpc_bp.v`) in place of the tracking slots; `build/cfg_ft8.v` |

The `bridge_top` designs share `build/bridge_common.tcl`; each one's
`build/<design>.tcl` names it, and `build/cfg_<design>.v`, read first,
`define`s its kind and blocks (`doc/plans/bridge-v3/MODE-DESIGNS.md`).

## Commands

```sh
make sim              # Icarus Verilog testbenches (sim/), must print PASS
make -C model         # PC tools: model/build/ft8_survey (phase A decode counts), ft4_dec
                      # (the S3's FT4 decoder on FT4Q slots, GET /ft4/iq: ft4_dec [-v] files...,
                      # against jt9's decodes in file.jt9 when there is one)
make lint             # Verilator -Wall
make build            # both bitstreams with Gowin EDA Education, headless
make load-pinfinder   # load into the FPGA's SRAM over the Dock's USB-JTAG
make load-bridge
make ota-bridge       # into the FPGA's flash through the S3 over Wi-Fi (design 0.9 or later
                      # running; BRIDGE=host); it starts at the Dock's reconfigure key
make ota-bandlcd SLOT=2   # into the flash's slot 2 (1 MB each, 1-7), kept to switch to on the
                      # S3's /mode page (slot 0, the default, is the design the FPGA boots)
```

- **Tools:** `iverilog`, `verilator`, and Gowin EDA Education in
  `~/gowin-edu` (override with `GOWIN=...`). The Makefile runs `gw_sh` with a
  clean environment, `QT_QPA_PLATFORM=offscreen` and the system FreeType
  preloaded, which this Fedora system needs.
- **Table generators and helpers** are TypeScript, run with the
  repository's `tsx` (`npm install` at the top, node from `.nvmrc`):
  `npx tsx tools/gen_wf_rom.ts`, `gen_ft8_fir.ts` (with `remez.ts`, the
  same Parks-McClellan design as scipy's), `gen_ldpc_rom.ts`,
  `gen_osd_rom.ts`, `gen_demod_rom.ts`, `gen_trk_rom.ts > rtl/trk_sin_rom.v`,
  from this directory; `tools/fs2bin.ts` (the `.bin` for `make ota-*`),
  `tools/ft8q_wav.ts` (`GET /fpga-iq` to a WAV for jt9),
  `tools/gen_fpga_map.ts` (`make map-<design>`: `out/<design>/fpga-map.html`,
  where the device's logic, block RAM, DSP and DDR3 go, from the build's
  reports; run it after each build) and `sim/tb_trk_check.ts` (`make sim`)
  run the same way.
- **Outputs** go to `out/` (ignored): `out/<design>/impl/pnr/<design>.fs`
  (and `.bin`), the reports, `out/*.log` from the simulations.
- **Loading** needs the board on its **USB-JTAG** port (not USB-OTG). The
  debugger is an FTDI `0403:6010` "SIPEED JTAG Debugger"; Linux's `ftdi_sio`
  takes both its interfaces, and the programmer then fails with "Cable
  failed to open". Free interface 0 (JTAG) and keep 1 (the UART):

  ```sh
  # once, until the next replug (1-3 = the board's USB port, see `lsusb -t`)
  echo -n 1-3:1.0 | sudo tee /sys/bus/usb/drivers/ftdi_sio/unbind
  # for good
  sudo tee /etc/udev/rules.d/60-sipeed-tang-jtag.rules <<'RULE'
  ACTION=="bind", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_interface", DRIVER=="ftdi_sio", ATTRS{idVendor}=="0403", ATTRS{idProduct}=="6010", ATTRS{manufacturer}=="SIPEED", ATTR{bInterfaceNumber}=="00", RUN+="/bin/sh -c 'echo -n %k > /sys/bus/usb/drivers/ftdi_sio/unbind'"
  RULE
  sudo udevadm control --reload
  ```

  Gowin's own `50-programmer_usb.rules` does not fit: it matches the
  `6014` chip and unloads `ftdi_sio` for every device. Check the link with
  `programmer_cli --scan` (GW2A-18C, ID `0x0000081B`). `load-*` writes SRAM
  only (lost at power-off); `flash-*` writes the core board's SPI flash
  and verifies it (about 20 s), so the FPGA boots that design on its own.
  `bridge` is in the flash since 2026-12-04. Updates without a USB cable
  come later, with the S3's update path. The Makefile preloads the system
  zlib and FreeType: the Gowin tools' bundled copies are too old for
  Fedora's libraries.
- **Before loading `bridge` with cables fitted:** follow the checks in
  `hardware/bridge-v3/layout/wiring.html`. The pin finder first, with no
  cables.
