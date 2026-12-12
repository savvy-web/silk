#!/usr/bin/env bash
# A small script for kcov to cover. Used by the tools-save and tools-restore jobs of act-test.yml.
square() {
	echo $(($1 * $1))
}

if [ "$(square 3)" = "9" ]; then
	echo "three squared is nine"
else
	echo "unreachable"
fi
