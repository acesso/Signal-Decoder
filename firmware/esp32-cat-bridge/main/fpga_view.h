// The station display's views and the Dock's keys (bridge v3, FPGA design
// 0.6 and later; the band view and the glyphs 0.7; doc/plans/bridge-v3/DESIGN.md,
// "Station display"). A design that leaves the display out (STATUS bit 4, the
// board build since 0.18) makes this stand down, the keys included.
//
// The FPGA draws the ST7789 on its own: the waterfall from its own I/Q, and
// a text plane (6 x 8 px cells) around it or over the whole screen, with
// 128 glyphs this side defines (rules, boxes, the ruler's ticks and
// markers, made each frame). This side writes the text and picks the
// layout. It reads the Dock's keys 10 times a second (the FPGA debounces
// them and counts the presses):
//
//   S1        next view: main, waterfall, decodes, status, band (landscape)
//   S1 held   (0.6 s) the waterfall's contrast: presets of dB range and black level (48 dB;
//             32 dB +3; 24 dB +6, +9, +12 dB above the noise floor; 64 dB; 96 dB)
//   S2, S3    move the waterfall a quarter of its width down, up
//   S2, S3 held  zoom out, in (again every 0.4 s while held)
//   S0        the S3 LCD's next view (status_display.h)
//
// In the band view, moving past the I/Q band's +-40 kHz moves the radio's
// VFO over CAT (not while transmitting or while the FT8 automation runs);
// leaving the view puts it back.
//
// The choices are saved. After an FPGA reload (its registers back at their
// defaults) the layout, the glyphs, the waterfall set-up and all the text go
// again.
//
//   GET  /fpga-view         {"active":bool,"design":7,"view":"main","zoom":5,"span_hz":3000,
//                            "bin_hz":11.72,"gain":32,"range_db":48,"centre_ofs_hz":N,
//                            "ft8_zoom":N,"ft8_pan_hz":N,"band_zoom":N,"band_ofs_hz":N,
//                            "home_vfo":N,"keys_held":N,"presses":[S1,S2,S3,S0],"setups":N,
//                            "rows_sent":N,"glyphs_sent":N,"errors":N}
//   POST /fpga-view         any of {"view":0-4,"ft8_zoom":2-6,"band_zoom":0-6,"gain":16-64,"floor_db":-12-24,
//                            "ft8_pan_hz":N,"key":1-4 (S1-S3, S0, as if pressed),"long":true}
//   GET  /fpga-view/screen  what the FPGA was given: rows, cells, stride, x0 / 4, the
//                            text (big-endian words), the glyphs (128 x 6 bytes)
#pragma once

void fpga_view_start(void);
