// Timing constraints of the bridge design. Three clocks, unrelated to each other:
// the core board's 27 MHz oscillator, the system clock (pll108, 108 MHz), and the
// DDR3's (ddr_if: 398.25 MHz memory clock, its user side a quarter of it).
create_clock -name clk27 -period 37.037 -waveform {0 18.518} [get_ports {clk27}]
create_clock -name clk108 -period 9.259 -waveform {0 4.629} [get_nets {clk}]
create_clock -name ddr_x1 -period 10.044 -waveform {0 5.022} [get_nets {d_clk}]
create_clock -name ddr_x4 -period 2.511 -waveform {0 1.255} [get_nets {u_ddr/memory_clk}]
set_clock_groups -asynchronous -group [get_clocks {clk27}] -group [get_clocks {clk108}] -group [get_clocks {ddr_x1}] -group [get_clocks {ddr_x4}]
// The ring's read buffer: the beat at the port's pointer, a 16-to-1 choice of 128 bits. The port moves
// at bit 4 of a byte and wants its next byte at the byte's end (design 0.17): two clocks are plenty
set_multicycle_path -from [get_regs {u_spi/ring_ptr*}] -to [get_regs {ring_beat_r*}] -setup -end 2
set_multicycle_path -from [get_regs {u_spi/ring_ptr*}] -to [get_regs {ring_beat_r*}] -hold -end 1
// The reset: one counter bit fanned out to most of the design, changing once (8 clocks after the PLL
// locks); a register leaving reset a clock late is harmless (0.25: the router took 1.8 ns past a clock)
set_multicycle_path -from [get_regs {rst_cnt*}] -setup -end 2
set_multicycle_path -from [get_regs {rst_cnt*}] -hold -end 1
// SPI register paths that move at byte rate (a byte is ~80 clocks at 10 MHz): the address byte to the
// text pointer (written at a later byte's end); the FT8 engines' window, in the designs that have them,
// in bridge_ldpc.sdc
set_multicycle_path -from [get_regs {u_spi/addr*}] -to [get_regs {u_spi/txt_ptr*}] -setup -end 2
set_multicycle_path -from [get_regs {u_spi/addr*}] -to [get_regs {u_spi/txt_ptr*}] -hold -end 1
