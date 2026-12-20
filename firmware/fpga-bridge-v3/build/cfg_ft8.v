// The ft8 design: FT8 channels (three from 0.27, ft8_multi) with the LDPC and OSD engines for the S3's
// decoders; no tracking slots, no full-span monitor; from 0.28 the DDR3 holds the channels' samples
// (ch_store, CFG_CHSTORE: the deep decoder's demodulator and the S3's FT4 receiver read them), no I/Q
// ring (MODE-DESIGNS.md). Read before bridge_top.v.
`define CFG_KIND        2     // 2 ft8
`define CFG_STATION_LCD 0
`define CFG_TRACK       0
`define CFG_LDPC        1
`define CFG_OSD         1
`define CFG_MONITOR     0
`define CFG_FT8_NCH     3
`define CFG_CHQ_AW      10    // the channel FIFO: 1024 samples (block RAM)
`define CFG_CHSTORE
