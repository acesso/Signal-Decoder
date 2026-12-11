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
# a design without the DDR3 (CFG_NO_RING): its pins and clocks out of the constraints, here in out/<design>
set f [open ../../build/cfg_$DESIGN.v]; set cfg [read $f]; close $f
if {[regexp {`define\s+CFG_NO_RING} $cfg]} {
    set f [open ../../cst/bridge.cst]; set o [open bridge_noddr.cst w]
    foreach l [split [read $f] "\n"] { if {![string match "*ddr_*" $l]} { puts $o $l } }
    close $f; close $o
    set f [open ../../cst/bridge.sdc]; set o [open bridge_noddr.sdc w]
    foreach l [split [read $f] "\n"] {
        if {[string match "*ddr_x*" $l] || [string match "*ring_ptr*" $l]} continue
        puts $o $l
    }
    puts $o {set_clock_groups -asynchronous -group [get_clocks {clk27}] -group [get_clocks {clk108}]}
    close $f; close $o
    add_file bridge_noddr.sdc
    add_file bridge_noddr.cst
} else {
    add_file ../../cst/bridge.sdc
    add_file ../../cst/bridge.cst
}
if {$DESIGN eq "ft8"} { add_file ../../cst/bridge_ldpc.sdc }
set_option -top_module bridge_top
set_option -output_base_name $DESIGN
set_option -verilog_std v2001
# T9 and P9 (J14 pins 6 and 5) are the SSPI DIN/DOUT pins; the board boots
# from its flash (MSPI), so they are free as GPIO.
set_option -use_sspi_as_gpio 1
# The MSPI pins (the configuration flash) become user IO once the design runs:
# flash_spi writes new bitstreams into the flash (POST /fpga-ota).
set_option -use_mspi_as_gpio 1
# RECONFIG_N (B10) stays a configuration pin: as a GPIO (designs 0.20-0.21) a pulse from the design
# did not reload the chip, and the Dock's KEY4 stopped reloading it too.
# The router's timing-driven option: with every block RAM used, the default
# routing missed 108 MHz by a few tenths of a ns (0.13). The placer's timing
# option too: without it 0.15 missed the DDR3 clock (99.56 MHz) by 0.3 ns.
set_option -route_option 1
set_option -place_option 1
run all
