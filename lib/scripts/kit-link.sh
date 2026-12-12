#!/usr/bin/env bash
# Says whether this tree carries a machine-local kit link, for the workflows that must withhold what cannot run on a
# runner while one is in place.
#
#   bash lib/scripts/kit-link.sh [<what the calling workflow withholds while linked>]
#
# A link is an entry of the `overrides:` block of `pnpm-workspace.yaml` whose value is a `file:` or `link:` path that
# leaves the repository (`../…`, an absolute path or `~`). Such a path exists only on the machine that made it, so on a
# runner `pnpm install` fails and nothing that needs `node_modules` can run: the unit suite, a fresh build, the schema
# check, a release. The committed bundles need no install, so the jobs that run them stay the check.
#
# It prints `linked=true|false` and `packages=<names, comma separated>`, appends both to `GITHUB_OUTPUT` when that is
# set, and, when linked, prints one notice and writes the packages and what is withheld to the job summary.
#
# Only the block form pnpm writes is read. A missing file or an `overrides:` written on one line exits 2: a tree this
# script cannot read must fail its job, never pass for unlinked (red jobs) or for linked (tests withheld for nothing).
#
# `KIT_LINK_FILE` names another file to read (the tests use it).
set -euo pipefail

file="${KIT_LINK_FILE:-pnpm-workspace.yaml}"
withheld="${1:-}"

if [ ! -f "$file" ]; then
	echo "::error::kit-link: $file does not exist, so the tree cannot be read for a link"
	exit 2
fi

if grep -Eq '^overrides:[[:space:]]*[^[:space:]#]' "$file"; then
	echo "::error::kit-link: \`overrides:\` in $file is not in block form, so it cannot be read for a link"
	exit 2
fi

# One line per link: the package, a tab, the override's value.
links="$(
	awk '
		/^overrides:/ { inside = 1; next }
		inside && /^[^[:space:]#]/ { inside = 0 }
		inside && /^[[:space:]]+[^[:space:]#]/ {
			line = $0
			sub(/^[[:space:]]+/, "", line)
			at = index(line, ": ")
			if (at == 0) next
			name = substr(line, 1, at - 1)
			value = substr(line, at + 2)
			sub(/[[:space:]]+#.*$/, "", value)
			sub(/[[:space:]]+$/, "", value)
			gsub(/^["\047]|["\047]$/, "", name)
			gsub(/^["\047]|["\047]$/, "", value)
			if (value ~ /^(file|link):(\.\.(\/|$)|\/|~)/) print name "\t" value
		}
	' "$file"
)"

if [ -n "$links" ]; then
	linked=true
	packages="$(printf '%s\n' "$links" | cut -f1 | paste -sd, -)"
else
	linked=false
	packages=""
fi

echo "linked=$linked"
echo "packages=$packages"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
	{
		echo "linked=$linked"
		echo "packages=$packages"
	} >>"$GITHUB_OUTPUT"
fi

if [ "$linked" = true ]; then
	echo "::notice title=Kit link in place::Linked: $packages.${withheld:+ Withheld: $withheld.}"
	if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
		{
			echo "### Kit link in place"
			echo
			echo "These overrides in \`$file\` are paths on a developer's machine, so nothing that needs an install can run here."
			echo
			echo "| Package | Override |"
			echo "| --- | --- |"
			printf '%s\n' "$links" | while IFS="$(printf '\t')" read -r name value; do
				echo "| \`$name\` | \`$value\` |"
			done
			if [ -n "$withheld" ]; then
				echo
				echo "Withheld: $withheld."
			fi
		} >>"$GITHUB_STEP_SUMMARY"
	fi
fi
