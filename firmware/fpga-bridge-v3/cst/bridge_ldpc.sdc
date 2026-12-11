// The FT8 engines' window (designs with LDPC/OSD, the ft8 design; bridge.sdc holds the rest): the
// window's pointer to its read byte moves mid-byte and is wanted at the byte's end
set_multicycle_path -from [get_regs {u_spi/ld_ptr*}] -to [get_regs {u_spi/trk_rdata*}] -setup -end 2
set_multicycle_path -from [get_regs {u_spi/ld_ptr*}] -to [get_regs {u_spi/trk_rdata*}] -hold -end 1
