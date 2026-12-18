# Helpers for the jobs of act-test.yml that read the runner's tool cache. Source it; it defines functions and runs nothing.
#
#   . lib/scripts/tool-cache.sh
#   record_of <tool> <version>   the entry's integrity record (`.effected-integrity.json`), or nothing
#   ident <file>                 the file's inode and modification time, which change when it is written again
#   mode_of <file>               the file's permission bits in octal, such as 644

# The record the installer wrote beside an entry, found under the tool's version directory (the architecture is
# one more directory the action does not need to spell).
record_of() {
	# A missing directory answers nothing, so the caller's own error line is what a person reads (the shell is `-e -o pipefail`).
	{ find "$RUNNER_TOOL_CACHE/$1/$2" -type f -name .effected-integrity.json 2>/dev/null || true; } | head -n 1
}

# GNU stat on Linux, BSD stat on macOS: the same two numbers.
ident() {
	stat -c '%i %Y' "$1" 2>/dev/null || stat -f '%i %m' "$1"
}

# The permission bits in octal, without the file type: `stat -c '%a'` on GNU, `stat -f '%Lp'` on BSD.
mode_of() {
	stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}
