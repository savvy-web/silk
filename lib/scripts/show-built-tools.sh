#!/usr/bin/env bash
# Prints what the tools-save and tools-restore jobs of act-test.yml could not know when they were written: the built
# trees and their markers, what kcov links and which of those libraries this runner does not have, and the packages
# the kcov build installs, on this runner. It reports and never decides: every command is guarded, whatever the
# shell's `-e` and `pipefail` do.
#
# Usage: bash lib/scripts/show-built-tools.sh
set -uo pipefail

cache="${RUNNER_TOOL_CACHE:-}"
echo "ImageOS: ${ImageOS:-unset}, namespace: ${NAMESPACE:-unset}"
echo "the built trees:"
{ find "$cache" -maxdepth 4 -path "$cache/silk-build-*" 2>/dev/null || true; } | sort
echo "the markers:"
for marker in $( { find "$cache" -type f -path "$cache/silk-build-*" -name built-by 2>/dev/null || true; } | sort ); do
	echo "$marker: $(cat "$marker")"
done

kcov="$( { find "$cache/silk-build-kcov" -type f -path '*/bin/kcov' 2>/dev/null || true; } | head -n 1)"
echo "kcov: ${kcov:-none}"
if [ -n "$kcov" ]; then
	"$kcov" --version || true
	if [ "$RUNNER_OS" = Linux ]; then
		echo "what kcov links (ldd):"
		ldd "$kcov" || true
		echo "libraries it cannot find:"
		ldd "$kcov" 2>&1 | grep 'not found' || echo none
	else
		echo "what kcov links (otool -L):"
		otool -L "$kcov" || true
		echo "the libraries the build carried in the tree, and what each links:"
		for dylib in $( { find "${kcov%/bin/kcov}/lib" -type f -name '*.dylib' 2>/dev/null || true; } | sort ); do
			otool -L "$dylib" || true
		done
		# Most system libraries are in the dynamic linker's cache and have no file, so only a library under Homebrew
		# is looked for.
		echo "libraries under Homebrew it cannot find:"
		missing=0
		for lib in $(otool -L "$kcov" | awk 'NR > 1 { print $1 }'); do
			case "$lib" in
			/opt/homebrew/* | /usr/local/*) test -e "$lib" || {
				echo "missing: $lib"
				missing=1
			} ;;
			esac
		done
		test "$missing" = 1 || echo none
	fi
fi

echo "the packages the kcov build installs, on this runner:"
if [ "$RUNNER_OS" = Linux ]; then
	dpkg-query -W -f '${Package} ${Version}\n' cmake g++ libdw-dev libdw1t64 binutils-dev libbinutils libcurl4-openssl-dev libcurl4t64 zlib1g-dev pkg-config 2>&1 || true
else
	brew list --versions dwarfutils openssl@3 cmake 2>&1 || true
	# Where the headers and libraries the kcov build is told about are, whatever their directory is called.
	for formula in dwarfutils openssl@3; do
		prefix="$(brew --prefix "$formula" 2>/dev/null || true)"
		echo "$formula: ${prefix:-not installed}"
		if [ -n "$prefix" ]; then
			{ find "$prefix/include" -maxdepth 2 \( -name libdwarf.h -o -name dwarf.h \) 2>/dev/null || true; } | sort
			{ find "$prefix/lib" -maxdepth 1 \( -name 'libdwarf*' -o -name 'libcrypto*' -o -name 'libssl*' \) 2>/dev/null || true; } | sort
		fi
	done
fi

rustc="$( { find "$cache/silk-build-rust" -type f -path '*/cargo/bin/rustc' 2>/dev/null || true; } | head -n 1)"
echo "rustc: ${rustc:-none}"
if [ -n "$rustc" ]; then
	prefix="${rustc%/cargo/bin/rustc}"
	ls -l "$prefix/cargo/bin" || true
	{ find "$prefix/rustup" -maxdepth 2 2>/dev/null || true; } | sort
	RUSTUP_HOME="$prefix/rustup" CARGO_HOME="$prefix/cargo" "$rustc" --version || true
fi
exit 0
