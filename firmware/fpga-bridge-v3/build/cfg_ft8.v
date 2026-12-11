// The ft8 design: FT8 channels (three from 0.27, ft8_multi) with the LDPC and OSD engines for the S3's
// decoders; no tracking slots, no full-span monitor, and (0.27) no DDR3 and I/Q ring, which only they
// read (their room is the channels' and the engines'; MODE-DESIGNS.md). Read before bridge_top.v.
`define CFG_KIND        2     // 2 ft8
`define CFG_STATION_LCD 0
`define CFG_TRACK       0
`define CFG_LDPC        1
`define CFG_OSD         1
`define CFG_MONITOR     0
`define CFG_FT8_NCH     3
`define CFG_NO_RING
