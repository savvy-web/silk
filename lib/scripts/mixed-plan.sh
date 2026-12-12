#!/usr/bin/env bash
# Builds the plan of the tools-save and tools-restore jobs of act-test.yml with `jq`, from the fixtures in
# `.github/fixtures/tools` and this host's actionlint in `hosts.json`, so that no version is written twice, and appends
# `plan=<the plan>` to the file `GITHUB_OUTPUT` names.
#
# Usage: FIXTURES="kcov-linux.json rust.json" NAMESPACE=<namespace> bash lib/scripts/mixed-plan.sh <plan id>
#
# The markers the plan's operations read must name `tools-save`, the job that builds the trees, whichever job runs the
# plan: `tools-restore` fails there if it built a tree again after a restore. Run it from the repository's root.
set -euo pipefail

id="$1"
dir=.github/fixtures/tools
key="${RUNNER_OS}-${RUNNER_ARCH}"

jq -e --arg key "$key" 'has($key)' "$dir/hosts.json" >/dev/null || {
	echo "::error::$dir/hosts.json has no entry for $key"
	exit 1
}
actionlint="$(jq -c --arg key "$key" '.[$key].actionlint' "$dir/hosts.json")"

files=()
for fixture in $FIXTURES; do files+=("$dir/$fixture"); done

plan="$(jq -s -c -L "$dir" --arg id "$id" --argjson actionlint "$actionlint" --arg namespace "$NAMESPACE" \
	'include "tools"; mixed_plan($id; .; $actionlint; $namespace; "tools-save")' "${files[@]}")"

echo "the fixtures for $key: $FIXTURES; namespace $NAMESPACE"
jq '.setup.tools | map({ kind, name, version })' <<<"$plan"
echo "operations: $(jq -r '.operations | map(.id) | join(" ")' <<<"$plan")"
echo "plan=$plan" >>"$GITHUB_OUTPUT"
