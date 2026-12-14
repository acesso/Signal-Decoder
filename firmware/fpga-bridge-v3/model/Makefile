# PC models and tools for bridge v3 (phase A). Builds against the repo's ft8_lib.
FT8LIB = ../../../lib/ft8_lib
SRC = $(wildcard $(FT8LIB)/ft8/*.c) $(wildcard $(FT8LIB)/common/*.c) $(wildcard $(FT8LIB)/fft/*.c)
CFLAGS = -O3 -march=native -Wall -Wno-unused-function -Wno-unused-const-variable -Wno-format -Wno-discarded-qualifiers -I$(FT8LIB) -DHAVE_STPCPY
BUILD = build

all: $(BUILD)/ft8_survey $(BUILD)/ft8_chan $(BUILD)/ft8_wfdec $(BUILD)/ft4_dec

$(BUILD)/ft8_survey: ft8_survey.c $(SRC)
	mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -o $@ ft8_survey.c $(SRC) -lm

$(BUILD)/ft8_chan: ft8_chan.c ft8_fir_taps.h $(SRC)
	mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -o $@ ft8_chan.c $(SRC) -lm

DEEP = ../../esp32-cat-bridge/main/ft8_deep.c
$(BUILD)/ft8_wfdec: ft8_wfdec.c $(DEEP) $(SRC)
	mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -DFT8D_PC -I../../esp32-cat-bridge/main -o $@ ft8_wfdec.c $(DEEP) $(SRC) -lm -lpthread

FT4 = ../../esp32-cat-bridge/main/ft4_deep.c
$(BUILD)/ft4_dec: ft4_dec.c $(FT4) $(DEEP) $(SRC)
	mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -DFT8D_PC -I../../esp32-cat-bridge/main -o $@ ft4_dec.c $(FT4) $(DEEP) $(SRC) -lm -lpthread

clean:
	rm -rf $(BUILD)

.PHONY: all clean
