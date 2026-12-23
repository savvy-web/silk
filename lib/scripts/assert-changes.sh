#!/usr/bin/env bash
# Asserts the changes document the `artifacts` jobs of act-test.yml downloaded, against the `result` output of the run
# that uploaded it and against what that job's plan did to this repository at GITHUB_SHA: it added one line to
# docs/README.md, added added-by-the-plan.txt and deleted LICENSE. Each assert prints the expected and the actual
# value, and the script fails at the end if any differed.
#
# Usage: RESULT=… GITHUB_SHA=… bash lib/scripts/assert-changes.sh <changes.json>
#
# Run it from the root of a checkout of GITHUB_SHA. Needs `git`, `jq` and `sha256sum`.
set -euo pipefail

file="$1"
failed=0

# assert <what> <expected> <actual>: prints both, and remembers a difference.
assert() {
	if [ "$2" = "$3" ]; then
		echo "ok   $1: $3"
	else
		echo "::error::$1: expected '$2', got '$3'"
		failed=1
	fi
}
result() { jq -r "$1" <<<"$RESULT"; }

assert "conclusion" "success" "$(result '.conclusion')"
assert "phases" "plan:success,checkout:success,operations:success,artifacts:success" \
	"$(result '[.phases[] | .name + ":" + .conclusion] | join(",")')"
assert "artifacts in the result" "1" "$(result '.artifacts | length')"
assert "sha256" "$(result '.artifacts[0].digest')" "$(sha256sum "$file" | cut -d ' ' -f 1)"
assert "size" "$(result '.artifacts[0].size')" "$(wc -c <"$file" | tr -d ' ')"

# shellcheck disable=SC2016 # `$schema` is the JSON key, not a variable.
assert "document" "$(result '.["$schema"] | sub("action.json$"; "changes.json")')" "$(jq -r '.["$schema"]' "$file")"
assert "commit" "$GITHUB_SHA" "$(jq -r '.commit' "$file")"
# The contract's order is by UTF-16 code unit, so the upper-case name comes first.
assert "paths, in order" '["LICENSE","added-by-the-plan.txt","docs/README.md"]' "$(jq -c '[.files[].path]' "$file")"
assert "the deleted file" '{"deleted":true,"path":"LICENSE"}' "$(jq -cS '.files[] | select(.path == "LICENSE")' "$file")"

# Contents are compared byte for byte, trailing newlines included.
content() {
	jq -j --arg path "$1" '.files[] | select(.path == $path) | .content' "$file"
}
same() {
	if cmp -s - <(content "$1"); then
		echo "ok   content of $1"
	else
		echo "::error::content of $1 is not what the plan wrote"
		failed=1
	fi
}
printf 'added by the plan\n' | same added-by-the-plan.txt
{
	git show "$GITHUB_SHA:docs/README.md"
	printf 'a line the plan added\n'
} | same docs/README.md

exit "$failed"
