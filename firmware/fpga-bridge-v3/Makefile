# Bridge v3 FPGA (Tang Primer 20K, GW2A-LV18PG256C8/I7).
#   make sim     run every testbench (Icarus Verilog)
#   make lint    Verilator lint of the RTL
#   make build   bitstreams with Gowin EDA Education (~/gowin-edu), headless
#   make load-<design>   load a bitstream into the FPGA's SRAM (board on USB-JTAG; lost at power-off)
#   make flash-<design>  write it to the core board's SPI flash, with verify (the FPGA boots from it)
#   make ota-<design>    the same through the S3 over Wi-Fi (POST /fpga-ota; design 0.9 or later
#                        running; BRIDGE=host, default usdx-bridge-s3.local); it starts at
#                        the next reconfiguration (the Dock's reconfigure key, or a power cycle)
#   make map-<design>    out/<design>/fpga-map.html: the build's resource map (tools/gen_fpga_map.ts)
RTL      := rtl/sync3.v rtl/i2s_rx.v rtl/spi_regs.v rtl/pll108.v rtl/mon_fft.v rtl/mon_cmc.v rtl/mon_view.v rtl/wf_rom.v rtl/tft_view.v rtl/ft8_chan.v rtl/ft8_multi.v rtl/ft8_rom.v rtl/ch_fifo.v rtl/flash_spi.v rtl/ddr_if.v rtl/iq_ring.v rtl/trk_chan.v rtl/trk_sin_rom.v rtl/ldpc_bp.v rtl/ldpc_tabs.v rtl/osd_eng.v rtl/osd_tab.v rtl/ch_store.v rtl/ch_win.v rtl/ch_arb.v rtl/ft8_demod.v rtl/dm_macc.v rtl/dm_link.v rtl/led_wave.v
GOWIN    ?= $(HOME)/gowin-edu
SLOT     ?= 0
VERSION  := $(shell sed -n "s/.*VER_MAJ = 8'd\([0-9]*\), VER_MIN = 8'd\([0-9]*\);.*/\1.\2/p" rtl/spi_regs.v)
BRIDGE   ?= usdx-bridge-s3.local
# the TypeScript tools (tools/, sim/*.ts): the repository's tsx (npm install at the top first)
TSX      ?= $(abspath ../../node_modules/.bin/tsx)
GW_SH    := env -i HOME=$(HOME) PATH=/usr/bin:/bin LANG=C.UTF-8 QT_QPA_PLATFORM=offscreen \
            LD_PRELOAD=/lib64/libfreetype.so.6 $(GOWIN)/IDE/bin/gw_sh
# The system zlib goes first: the bundled libz is older than the system's libpng needs.
PROG     := env -i HOME=$(HOME) PATH=/usr/bin:/bin LANG=C.UTF-8 QT_QPA_PLATFORM=offscreen \
            LD_PRELOAD="/lib64/libz.so.1 /lib64/libfreetype.so.6" $(GOWIN)/Programmer/bin/programmer_cli
DESIGNS  := bridge bandlcd ft8 pinfinder

.PHONY: sim lint build clean $(addprefix load-,$(DESIGNS)) $(addprefix flash-,$(DESIGNS)) $(addprefix ota-,$(DESIGNS))

sim: out/tb_bridge.ok out/tb_pinfinder.ok out/tb_chfifo.ok out/tb_flash.ok out/tb_mon.ok out/tb_trk.ok out/tb_ldpc.ok out/tb_osd.ok out/tb_cmc.ok out/tb_led.ok   # out/tb_sdrec.ok: the SD recorder, not in the design now

out/tb_bridge.ok: sim/tb_bridge.v sim/flash_model.v rtl/bridge_top.v $(RTL) rtl/mon_cos.hex rtl/ldpc_edges.hex rtl/osd_gen.hex rtl/wf_sin.hex
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -s tb_bridge -o out/tb_bridge.vvp sim/tb_bridge.v sim/flash_model.v rtl/bridge_top.v $(RTL)
	cp rtl/mon_cos.hex rtl/ldpc_edges.hex rtl/osd_gen.hex rtl/wf_sin.hex out/
	cd out && vvp -n tb_bridge.vvp | tee tb_bridge.log
	grep -q '^PASS tb_bridge' out/tb_bridge.log && touch $@

# the LED row's wave (0.30): off, the three waves, their rates
out/tb_led.ok: sim/tb_led.v rtl/led_wave.v
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_led.vvp sim/tb_led.v rtl/led_wave.v
	cd out && vvp -n tb_led.vvp | tee tb_led.log
	grep -q '^PASS tb_led' out/tb_led.log && touch $@

out/tb_sdrec.ok: sim/tb_sdrec.v sim/sd_card_model.v rtl/sd_rec.v rtl/sd_spi.v
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_sdrec.vvp sim/tb_sdrec.v sim/sd_card_model.v rtl/sd_rec.v rtl/sd_spi.v
	cd out && vvp -n tb_sdrec.vvp | tee tb_sdrec.log
	grep -q '^PASS tb_sdrec' out/tb_sdrec.log && touch $@

out/tb_flash.ok: sim/tb_flash.v sim/flash_model.v rtl/flash_spi.v
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_flash.vvp sim/tb_flash.v sim/flash_model.v rtl/flash_spi.v
	cd out && vvp -n tb_flash.vvp | tee tb_flash.log
	grep -q '^PASS tb_flash' out/tb_flash.log && touch $@

# the LDPC engine against the model's calls on recorded windows (sim/ldpc_vec.txt: model/build/ft8_wfdec
# --iq --bpq 6 --bpq-scale 3 --bpq-dump)
out/tb_ldpc.ok: sim/tb_ldpc.v sim/ldpc_vec.txt rtl/ldpc_bp.v rtl/ldpc_tabs.v rtl/ldpc_edges.hex
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_ldpc.vvp sim/tb_ldpc.v rtl/ldpc_bp.v rtl/ldpc_tabs.v
	cp rtl/ldpc_edges.hex sim/ldpc_vec.txt out/
	cd out && vvp -n tb_ldpc.vvp | tee tb_ldpc.log
	grep -q '^PASS tb_ldpc' out/tb_ldpc.log && touch $@

# the OSD engine against the model's calls (sim/osd_vec.txt: the first 40 of ft8_wfdec --osdq 6
# --osdq-scale 3 --osdq-dump's; a call is ~22,000 clocks, ~20 s of simulation)
out/tb_osd.ok: sim/tb_osd.v sim/osd_vec.txt rtl/osd_eng.v rtl/osd_tab.v rtl/osd_gen.hex
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_osd.vvp sim/tb_osd.v rtl/osd_eng.v rtl/osd_tab.v
	cp rtl/osd_gen.hex sim/osd_vec.txt out/
	cd out && vvp -n tb_osd.vvp | tee tb_osd.log
	grep -q '^PASS tb_osd' out/tb_osd.log && touch $@

# the deep decoder's demodulator and the channel store against the model's integers (sim/dm_vec.txt: a
# window and 6 of its candidates, chosen for the window's start and the searches' ends, from
# model/build/ft8_wfdec --iq --ds 3 --dm-dump; a candidate is ~253,000 clocks, ~2.5 min of simulation:
# not in `make sim`)
out/tb_demod.ok: sim/tb_demod.v sim/dm_vec.txt rtl/ft8_demod.v rtl/dm_macc.v rtl/ch_store.v rtl/dm_sin.hex rtl/dm_h1.hex rtl/dm_h2.hex
	@mkdir -p out
	# (dm_macc's DSP: Gowin's own simulation model of it)
	iverilog -g2012 -DSIM -Wall -s tb_demod -o out/tb_demod.vvp sim/tb_demod.v rtl/ft8_demod.v rtl/dm_macc.v rtl/ch_store.v \
	    $(GOWIN)/IDE/simlib/gw2a/prim_sim.v
	cp rtl/dm_sin.hex rtl/dm_h1.hex rtl/dm_h2.hex sim/dm_vec.txt out/
	cd out && vvp -n tb_demod.vvp | tee tb_demod.log
	grep -q '^PASS tb_demod' out/tb_demod.log && touch $@

out/tb_trk.ok: sim/tb_trk.v sim/tb_trk_check.ts rtl/trk_chan.v rtl/trk_sin_rom.v
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_trk.vvp sim/tb_trk.v rtl/trk_chan.v rtl/trk_sin_rom.v
	cd out && vvp -n tb_trk.vvp > /dev/null && $(TSX) ../sim/tb_trk_check.ts tb_trk.txt | tee tb_trk.log
	grep -q '^PASS' out/tb_trk.log && touch $@

out/tb_cmc.ok: sim/tb_cmc.v rtl/mon_cmc.v
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_cmc.vvp sim/tb_cmc.v rtl/mon_cmc.v
	cd out && vvp -n tb_cmc.vvp | tee tb_cmc.log
	grep -q '^PASS tb_cmc' out/tb_cmc.log && touch $@

out/tb_mon.ok: sim/tb_mon.v rtl/mon_fft.v rtl/mon_cmc.v rtl/mon_view.v rtl/mon_cos.hex
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_mon.vvp sim/tb_mon.v rtl/mon_fft.v rtl/mon_cmc.v rtl/mon_view.v
	cp rtl/mon_cos.hex out/
	cd out && vvp -n tb_mon.vvp | tee tb_mon.log
	grep -q '^PASS tb_mon' out/tb_mon.log && touch $@

out/tb_chfifo.ok: sim/tb_chfifo.v rtl/ch_fifo.v
	mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_chfifo.vvp sim/tb_chfifo.v rtl/ch_fifo.v
	cd out && vvp -n tb_chfifo.vvp | tee tb_chfifo.log
	grep -q '^PASS tb_chfifo' out/tb_chfifo.log && touch $@

# ft8_multi's channels against ft8_chan at each NCO, bit for bit (not in `sim`: four channel datapaths
# and the generated ROMs' case statements make it the slowest bench, well over an hour in iverilog)
out/tb_ft8m.ok: sim/tb_ft8m.v rtl/ft8_multi.v rtl/ft8_chan.v rtl/ft8_rom.v rtl/wf_rom.v rtl/wf_sin.hex
	mkdir -p out
	cp rtl/wf_sin.hex out/
	iverilog -g2012 -DSIM -Wall -o out/tb_ft8m.vvp sim/tb_ft8m.v rtl/ft8_multi.v rtl/ft8_chan.v rtl/ft8_rom.v rtl/wf_rom.v
	cd out && vvp -n tb_ft8m.vvp | tee tb_ft8m.log
	grep -q '^PASS tb_ft8m' out/tb_ft8m.log && touch $@

out/tb_pinfinder.ok: sim/tb_pinfinder.v rtl/pinfinder_top.v
	@mkdir -p out
	iverilog -g2012 -DSIM -Wall -o out/tb_pinfinder.vvp sim/tb_pinfinder.v rtl/pinfinder_top.v
	cd out && vvp -n tb_pinfinder.vvp | tee tb_pinfinder.log
	grep -q '^PASS tb_pinfinder' out/tb_pinfinder.log && touch $@

lint:
	verilator --lint-only -Wall -Wno-PROCASSINIT -DSIM --top-module bridge_top rtl/bridge_top.v $(RTL)
	verilator --lint-only -Wall -Wno-PROCASSINIT --top-module pinfinder_top rtl/pinfinder_top.v

build: $(foreach d,$(DESIGNS),out/$(d)/impl/pnr/$(d).fs)

# One rule per design: a pattern rule cannot use % twice.
define DESIGN_RULES
out/$(1)/impl/pnr/$(1).fs: build/$(1).tcl $(wildcard build/*.tcl build/cfg_*.v rtl/*.v cst/*.cst)
	@mkdir -p out/$(1)
	cd out/$(1) && $$(GW_SH) ../../build/$(1).tcl > build.log 2>&1 || (grep -E 'ERROR|error' build.log; exit 1)
	@grep -E 'Logic  |Register  |BSRAM|DSP|PLL|I/O Port' out/$(1)/impl/pnr/$(1).rpt.txt | head -8 || true

load-$(1): out/$(1)/impl/pnr/$(1).fs
	$$(PROG) --device GW2A-18C --operation_index 2 --fsFile $$(abspath $$<)

flash-$(1): out/$(1)/impl/pnr/$(1).fs
	$$(PROG) --device GW2A-18C --operation_index 37 --fsFile $$(abspath $$<)

out/$(1).bin: out/$(1)/impl/pnr/$(1).fs tools/fs2bin.ts
	$$(TSX) tools/fs2bin.ts $$< $$@

# SLOT=n (0-7): the flash's 1 MB slot (0, the default, is the design the FPGA boots); the S3 notes
# the design's name (bridge's is "band") and version (rtl/spi_regs.v) in its catalog (MODE-DESIGNS.md)
ota-$(1): out/$(1).bin
	curl -sS --max-time 900 -X POST --data-binary @$$< "http://$$(BRIDGE)/fpga-ota?slot=$$(SLOT)&name=$(if $(filter bridge,$(1)),band,$(1))&version=$$(VERSION)"
endef
$(foreach d,$(DESIGNS),$(eval $(call DESIGN_RULES,$(d))))

# the resource map of a build (any design in out/, e.g. make map-ft8x): out/<design>/fpga-map.html, from its
# reports (and impl/pnr/<design>.posp, if the build wrote one); it reads the build, never runs one
map-%:
	$(TSX) tools/gen_fpga_map.ts out/$*

clean:
	rm -rf out
