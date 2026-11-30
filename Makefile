.PHONY: all driver sound

all: driver sound

driver.bin: driver.cc Makefile
	clang++ -o $@ -O2 $<

driver: driver.bin

sound.bin: sound.cc Makefile
	clang++ -std=c++17 -Wall -Wextra -O2 -o $@ $< -lpulse-simple -lpulse -lm

sound: sound.bin
