# Gowin EDA (gw_sh) build of a bridge design, sourced by build/<design>.tcl (which sets DESIGN); run
# from out/<design> (see the Makefile). build/cfg_<design>.v, first, holds the design's `defines:
# its kind and which blocks bridge_top builds (doc/plans/bridge-v3/MODE-DESIGNS.md).
set_device -name GW2A-18C GW2A-LV18PG256C8/I7
add_file ../../build/cfg_$DESIGN.v
add_file ../../rtl/bridge_top.v
add_file ../../rtl/sync3.v
add_file ../../rtl/i2s_rx.v
add_file ../../rtl/spi_regs.v
add_file ../../rtl/pll108.v
add_file ../../rtl/mon_fft.v
add_file ../../rtl/mon_cmc.v
add_file ../../rtl/mon_view.v
add_file ../../rtl/wf_rom.v
add_file ../../rtl/tft_view.v
add_file ../../rtl/ft8_chan.v
add_file ../../rtl/ft8_multi.v
add_file ../../rtl/ft8_rom.v
add_file ../../rtl/ch_fifo.v
add_file ../../rtl/ch_store.v
add_file ../../rtl/ch_arb.v
add_file ../../rtl/ch_win.v
add_file ../../rtl/ft8_demod.v
add_file ../../rtl/dm_macc.v
add_file ../../rtl/dm_link.v
add_file ../../rtl/led_wave.v
add_file ../../rtl/flash_spi.v
add_file ../../rtl/ddr_if.v
add_file ../../rtl/iq_ring.v
add_file ../../rtl/trk_chan.v
add_file ../../rtl/trk_sin_rom.v
add_file ../../rtl/ldpc_bp.v
add_file ../../rtl/ldpc_tabs.v
add_file ../../rtl/osd_eng.v
add_file ../../rtl/osd_tab.v
add_file ../../rtl/ip/ddr3_memory_interface.v
# The timing constraints, one file in out/<design> (a project keeps one SDC: a second replaced the
# first, its clocks and their groups, in the ft8 designs 0.24-0.27): bridge.sdc, and for a design with
# the FT8 engines bridge_ldpc.sdc. A design without the DDR3 (CFG_NO_RING): its pins and clocks out
# of the constraints; without the I/Q ring (that, or CFG_CHSTORE): the ring's paths.
set f [open ../../build/cfg_$DESIGN.v]; set cfg [read $f]; close $f
set noddr [regexp {`define\s+CFG_NO_RING} $cfg]
set noring [expr {$noddr || [regexp {`define\s+CFG_CHSTORE} $cfg]}]
set f [open ../../cst/bridge.sdc]; set o [open bridge_$DESIGN.sdc w]
foreach l [split [read $f] "\n"] {
    if {$noddr && [string match "*ddr_x*" $l]} continue
    if {$noring && [string match "*ring_ptr*" $l]} continue
    puts $o $l
}
close $f
if {$noddr} { puts $o {set_clock_groups -asynchronous -group [get_clocks {clk27}] -group [get_clocks {clk108}]} }
if {$DESIGN eq "ft8"} { set f [open ../../cst/bridge_ldpc.sdc]; puts $o [read $f]; close $f }
close $o
add_file bridge_$DESIGN.sdc
if {$noddr} {
    set f [open ../../cst/bridge.cst]; set o [open bridge_noddr.cst w]
    foreach l [split [read $f] "\n"] { if {![string match "*ddr_*" $l]} { puts $o $l } }
    close $f; close $o
    add_file bridge_noddr.cst
} else {
    add_file ../../cst/bridge.cst
}
set_option -top_module bridge_top
set_option -output_base_name $DESIGN
set_option -verilog_std v2001
# T9 and P9 (J14 pins 6 and 5) are the SSPI DIN/DOUT pins; the board boots
# from its flash (MSPI), so they are free as GPIO.
set_option -use_sspi_as_gpio 1
# The MSPI pins (the configuration flash) become user IO once the design runs:
# flash_spi writes new bitstreams into the flash (POST /fpga-ota).
set_option -use_mspi_as_gpio 1
# DONE (C13) and READY (A13) carry the Dock's LED0/LED1: they show the configuration, then are user IO
# for the LED wave (led_wave, design 0.31).
set_option -use_done_as_gpio 1
set_option -use_ready_as_gpio 1
# RECONFIG_N (B10) stays a configuration pin: as a GPIO (designs 0.20-0.21) a pulse from the design
# did not reload the chip, and the Dock's KEY4 stopped reloading it too.
# The router's timing-driven option: with every block RAM used, the default
# routing missed 108 MHz by a few tenths of a ns (0.13). The placer's timing
# option too: without it 0.15 missed the DDR3 clock (99.56 MHz) by 0.3 ns.
set_option -route_option 1
set_option -place_option 1
# the placement file (impl/pnr/*.posp), for tools/gen_fpga_map.ts
set_option -gen_posp 1
run all
