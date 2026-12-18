#!/usr/bin/env bash
# Asserts the result of the plan `mixed-plan.sh` built, for the tools-save and tools-restore jobs of act-test.yml. Each
# assert prints the expected and the actual value, so one run tells as much as possible, and the script fails at the
# end if any differed.
#
# Usage: CONCLUSION=… RESULT=… PLAN=… bash lib/scripts/assert-mixed-plan.sh <origin> <cache>
#
# `<origin>` and `<cache>` are what each built tool's entry of `setup.tools` must say (`build miss` in the job that
# builds, `cache hit` in the job that restores), and the `download` must be verified, since its plan gave a digest.
# Run it from the repository's root.
set -euo pipefail

origin="$1"
cache="$2"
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
order() { jq -r '[.setup.tools[] | .kind + ":" + .name] | join(",")' <<<"$1"; }

assert "conclusion" "success" "$CONCLUSION"
assert "phases" "plan:success,setup:success,operations:success" "$(jq -r '[.phases[] | .name + ":" + .conclusion] | join(",")' <<<"$RESULT")"
# Every operation of the plan must pass. They include each built tool's marker, which must name `tools-save`.
assert "operations" "$(jq -r '[.operations[] | .id + ":success"] | join(",")' <<<"$PLAN")" "$(jq -r '[.operations[] | .id + ":" + .conclusion] | join(",")' <<<"$RESULT")"
assert "tool order" "$(order "$PLAN")" "$(order "$RESULT")"
assert "tools (origin $origin, cache $cache)" \
	"$(jq -cS -L .github/fixtures/tools --arg origin "$origin" --arg cache "$cache" 'include "tools"; expected_tools($origin; $cache)' <<<"$PLAN")" \
	"$(jq -cS '.setup.tools // "none"' <<<"$RESULT")"

exit "$failed"
