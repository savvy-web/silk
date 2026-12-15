# A `download` entry of a plan, from one tool's description in hosts.json.
#
# `$name` is the name the plan gives the tool (it names the entry in the tool cache), `$binary` the executable in it,
# and `$digest` the sha256 to give, or null to give none. Used by the tools-download job of act-test.yml.
def download($name; $spec; $binary; $digest):
  {
    kind: "download",
    name: $name,
    version: $spec.version,
    format: "tar",
    url: $spec.url,
    binary: $binary
  }
  + (if $spec.subdirectory == null then {} else { subdirectory: $spec.subdirectory } end)
  + (if $digest == null then {} else { sha256: $digest } end);

# An operation that checks actionlint prints the version asked for, from the same description as the `download`.
def actionlint_version($id; $spec):
  {
    kind: "run",
    id: $id,
    name: "actionlint prints the version asked for",
    command: ("actual=\"$(actionlint -version | sed -n 1p)\"; echo \"expected: " + $spec.version + "\"; echo \"actual:   $actual\"; test \"$actual\" = \"" + $spec.version + "\"")
  };

# The name of the variable that holds the path of the marker file a built tool writes: `KCOV_MARKER` for `kcov`. The
# fixture's `build` writes the name of the job that built the tree into it, and the fixture's `env` exports it.
def marker_variable: (.name | ascii_upcase) + "_MARKER";

# A `build` entry of a plan from a fixture. The fixture keeps `build` and `check` as lists of lines (JSON has no
# multi-line string) and writes its version once, as `@VERSION@` wherever a command needs it.
def build_tool($fixture):
  $fixture
  | if (.env // {} | has($fixture | marker_variable)) then . else error("the fixture of \(.name) does not export \($fixture | marker_variable)") end
  | .build |= (join("\n") | gsub("@VERSION@"; $fixture.version))
  | .check |= (join("\n") | gsub("@VERSION@"; $fixture.version));

# The `setup.tools` of a plan that mixes kinds: the first fixture, then one `download` of actionlint, then the rest of
# the fixtures. The list's order is the order they are set up in and the order of their directories on `PATH`.
def mixed_tools($fixtures; $actionlint):
  [build_tool($fixtures[0])]
  + [download("actionlint"; $actionlint; "actionlint"; $actionlint.sha256)]
  + [$fixtures[1:][] | build_tool(.)];

# An operation that checks the binary a name finds is the one in the tool's own directory of the tool cache.
def under_cache($id; $binary; $directory):
  {
    kind: "run",
    id: $id,
    name: "\($binary) is the one in the tool cache",
    command: "actual=\"$(command -v \($binary))\"; echo \"expected under: $RUNNER_TOOL_CACHE/\($directory)/\"; echo \"actual:   $actual\"; case \"$actual\" in \"$RUNNER_TOOL_CACHE\"/\($directory)/*) ;; *) exit 1 ;; esac"
  };

# The operations that use each tool, and the two that look at the list as a whole: the directories on `PATH` are in the
# list's order, and each built tree's marker names the job `$builder` that built it (a tree that was restored holds the
# name of the job that saved it, and a tree that was rebuilt holds the name of the job that rebuilt it).
def mixed_operations($fixtures; $actionlint; $builder):
  [
    $fixtures[]
    | . as $tool
    | (
        under_cache("\($tool.name)-path"; (if $tool.name == "rust" then "cargo" else $tool.name end); "silk-build-\($tool.name)/\($tool.version)"),
        (
          if $tool.name == "kcov" then
            {
              kind: "run",
              id: "kcov-covers",
              name: "kcov covers a shell script and leaves a coverage directory",
              command: "script=\"$RUNNER_TEMP/covered.sh\"; out=\"$RUNNER_TEMP/kcov-out\"; cp \"$GITHUB_WORKSPACE/.github/fixtures/tools/covered.sh\" \"$script\"; chmod +x \"$script\"; rm -rf \"$out\"; kcov \"$out\" \"$script\"; echo \"the coverage directory, $out:\"; find \"$out\" -maxdepth 2 | sort | sed -n 1,30p; test -d \"$out\"; test -n \"$(find \"$out\" -type f | head -n 1)\""
            }
          elif $tool.name == "rust" then
            {
              kind: "run",
              id: "cargo-builds",
              name: "cargo builds the crate and the program runs",
              command: "target=\"$RUNNER_TEMP/hello-target\"; rm -rf \"$target\"; cargo build --manifest-path \"$GITHUB_WORKSPACE/.github/fixtures/tools/hello-crate/Cargo.toml\" --target-dir \"$target\"; actual=\"$(\"$target/debug/hello\")\"; echo \"expected: hello from the built rust\"; echo \"actual:   $actual\"; test \"$actual\" = \"hello from the built rust\""
            }
          else empty end
        ),
        {
          kind: "run",
          id: "\($tool.name)-built-by",
          name: "\($tool.name) was built by \($builder)",
          command: "actual=\"$(cat \"$\($tool | marker_variable)\")\"; echo \"expected: \($builder)\"; echo \"actual:   $actual\"; test \"$actual\" = \"\($builder)\""
        }
      )
  ]
  + [
      under_cache("actionlint-path"; "actionlint"; "silk-tool-actionlint"),
      actionlint_version("actionlint-version"; $actionlint),
      {
        kind: "run",
        id: "path-order",
        name: "The tools' directories are on PATH in the list's order",
        command: (
          [mixed_tools($fixtures; $actionlint)[] | (if .kind == "build" then "silk-build-\(.name)/" else "silk-tool-\(.name)/" end) as $marker | "\(.name):/\($marker)"]
          | join(",")
          | "expected=\"" + ([mixed_tools($fixtures; $actionlint)[].name] | join(" ")) + "\"; actual=\"$(printf '%s' \"$PATH\" | tr ':' '\\n' | awk -v spec=\"" + . + "\" 'BEGIN { n = split(spec, s, \",\") } { for (i = 1; i <= n; i++) { split(s[i], p, \":\"); if (!(p[1] in seen) && index($0, p[2])) { seen[p[1]] = 1; printf \"%s%s\", sep, p[1]; sep = \" \" } } }')\"; echo \"expected: $expected\"; echo \"actual:   $actual\"; test \"$actual\" = \"$expected\""
        )
      }
    ];

# The whole plan of the tools-save and tools-restore jobs of act-test.yml.
def mixed_plan($id; $fixtures; $actionlint; $namespace; $builder):
  {
    "$schema": "https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-plan-1.0.0.json",
    id: $id,
    setup: { tools: mixed_tools($fixtures; $actionlint) },
    cache: { write: $namespace, read: [$namespace] },
    operations: mixed_operations($fixtures; $actionlint; $builder)
  };

# What the result's `setup.tools` must hold for a plan from `mixed_plan`, whose input is that plan: every built tool
# says the `$origin` and `$cache` the job expects, and the `download` has the digest the plan gave, so it is verified.
def expected_tools($origin; $cache):
  [
    .setup.tools[]
    | if .kind == "build" then { kind, name, version, origin: $origin, cache: $cache }
      else { kind, name, version, verified: has("sha256") } end
  ];
