// The S3 engine for the tracks' CW, RTTY and PSK (sdec.c): one decoder a track, on its tracking slot's
// I/Q, run by the slots' task (fpga_track.c) every 250 ms; no page needed. Their cost is fixed (one
// mode, one slot), so the S3 offers TRACK_DEC_MAX of them, and the page shows how many are free.
//
//   GET /tracks/text?id=N[&after=SEQ]  {"id","seq","text","lock","hz","quality","wpm","state"}
//        seq counts the characters ever read; with after, only the ones since (the last 2048 kept).
//        hz: RF where it listens (CW the tone, RTTY and PSK the centre); quality: PSK 0..1; wpm: CW.
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "tracks.h"

#define TRACK_DEC_MAX 4                 // one a tracking slot

/** A type the S3 engine decodes (cw, rtty, psk). */
bool track_dec_type(const char *type);
/** The tracks' decoders started and stopped to match them (the slots' task, under its lock). */
void track_dec_sync(const track_t *tr, int n);
/** A slot's new samples for its track: n complex samples from iq (I Q interleaved), the track's range as
 *  offsets from the slot's centre, and the slot's centre in RF (for the page). */
void track_dec_feed(uint16_t track, const int16_t *iq, int n, int rate, float lo, float hi, uint32_t centre_rf);
/** Decoders running, and whether this track has one. */
int track_dec_used(void);
bool track_dec_running(uint16_t track);
void track_dec_start(void);
