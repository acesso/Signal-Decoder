#!/bin/sh
# Host tests for the bridge's pure-logic modules (no ESP-IDF needed).
cd "$(dirname "$0")"
out="${TMPDIR:-/tmp}/ft8_seq_test.$$"
rc=0
cc -std=c11 -Wall -Wextra -Werror -o "$out" ft8_seq_test.c ../main/ft8_seq.c && "$out" || rc=1
cc -std=gnu11 -Wall -Wextra -Werror -o "$out" band_sched_test.c ../main/band_sched.c -lm && "$out" || rc=1
cc -std=gnu11 -Wall -Wextra -Werror -o "$out" qso_adif_test.c ../main/qso_adif.c && "$out" || rc=1
rm -f "$out"
exit $rc
