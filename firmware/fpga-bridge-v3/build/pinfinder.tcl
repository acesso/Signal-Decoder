# Gowin EDA (gw_sh) build of the pinfinder design; run from out/pinfinder (see the Makefile).
set_device -name GW2A-18C GW2A-LV18PG256C8/I7
add_file ../../rtl/pinfinder_top.v

add_file ../../cst/pinfinder.cst
set_option -top_module pinfinder_top
set_option -output_base_name pinfinder
set_option -verilog_std v2001
# T9 and P9 (J14 pins 6 and 5) are the SSPI DIN/DOUT pins; the board boots
# from its flash (MSPI), so they are free as GPIO.
set_option -use_sspi_as_gpio 1
run all
