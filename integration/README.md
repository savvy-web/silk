# Silk integration scenarios

The scenario runner drives purpose-built test repositories through the staging Silk bot and checks what the bot reports against what each scenario expects. It catches contract breaks between Silk, the action and the bot that unit tests on either side cannot see.

It is a private workspace package (`@integration/silk`). It is never published.

## What a scenario is

A scenario is a directory under `scenarios/`:

- `scenario.json` names the test repository, how the run starts (opening a pull request, or [committing changesets to `main`](#the-release-scenario)), and what each phase must produce.
- `files/` holds the files the run's commit adds to the repository, at the paths they take there. `.silk-scenario-run` is the runner's own: a scenario with that path fails to load.
- `files-again/`, optional, holds the files the second commit of [Pushing again](#pushing-again) adds or replaces, with the same rule. A scenario with such files and no `again` in its `checks` phase fails to load, since nothing would push them.

A run that opens a pull request works like this:

1. Read the repository's current `main`.
2. Build one commit with the overlay, plus a `.silk-scenario-run` file holding the run id and the scenario's name, through the GitHub API, so GitHub signs it. The bot does not start a lane that depends on files alone when its files passed in the last 14 days (Quality always runs). It fingerprints every file of the commit, so this file makes every run's lanes really run. The commit carries a `Signed-off-by` trailer unless the scenario sets `"signoff": false`.
3. Point a fresh branch `scenario/<name>/<run id>` at that commit, and open a pull request into `main`.
4. Wait for the bot's `Savvy Web` check run on that commit to complete, then up to 30 seconds more for the bot's other checks to complete. When open checks are the only thing short of the expectation, it waits up to 90 seconds beyond that, long enough for the bot's re-check to repair a check GitHub put back to in progress. A check still open after that is judged as it stands. The default deadline is 600 seconds per commit.
5. Compare every check run the bot App created on that commit with the expectation.
6. When the phase has `again` and the commit passed, push again (see [Pushing again](#pushing-again)). With `again.whileRunning`, steps 4 and 5 are skipped for this commit (see [Pushing while the first commit runs](#pushing-while-the-first-commit-runs)).
7. Close the pull request and delete the branch, whatever happened.

Each scenario declares the phases `checks`, `releasePr`, `publish` and `update`, and may declare `close`. A phase is either `active` or `pending`, with a reason. A scenario that opens a pull request can only judge `checks`, so its other phases are `pending`. A pending phase is reported as pending and never as a pass.

## Verdicts

- A missing check run fails the phase. So does a wrong conclusion, or a bot check run the scenario did not expect.
- No answer from the bot by the deadline fails the phase.
- Cleanup that leaves the pull request open or the branch behind fails the scenario, and so does cleanup that leaves a scenario changeset on `main` or a release pull request open.
- Any failed scenario makes the run exit 1. Pending phases do not.

The runner never retries a scenario to get a pass, and never merges anything.

## The release scenario

`single-release` proves that the bot opens, updates and closes a release pull request. Its trigger is the one that writes to `main`: it commits changesets there instead of opening a pull request. It still merges nothing, so the repository's version never moves, and it never writes to `changeset-release/main` or to the release pull request.

Only a repository marked for it in `src/repos.ts` may be written this way, which today is `savvy-web/silk-scenario-single` alone. A `push-main` scenario naming any other repository fails to load, before any API call, and so does one with a file that is not `.changeset/scenario-*.md`. The runner adds and removes only such files. Each commit is made through the Git API, so GitHub signs it, carries the runner's `Signed-off-by` trailer, and moves `main` without force: when `main` moved meanwhile, that step fails.

```json
{
 "_tag": "push-main",
 "commitMessage": "fix: add a first scenario change to release",
 "againMessage": "feat: add a second scenario change to release",
 "removeMessage": "chore: remove the scenario changesets"
}
```

`files/` holds the changesets of the first commit and `files-again/` those of the second. `checks` is `active` with the checks the bot must report on the first commit, judged as above. `releasePr`, `update` and the optional `close` are `active` with no expectation, only an optional `deadlineSeconds`, since what each must show follows from the commits. `publish` stays `pending`.

1. Before any scenario of the repository starts, whether or not it is this one: remove the `.changeset/scenario-*.md` a killed run left on `main`, and wait up to 180 seconds for an open release pull request to close. If that fails, every scenario of the repository fails with its reason and none is driven.
2. Commit `files/` to `main`, and judge the bot's checks on that commit (`checks`).
3. Wait for an open pull request from `changeset-release/main` whose head has that commit as its only parent (`releasePr`). Its commit must be verified and made by `savvy-web-staging[bot]`, its title must be `release: <version>` with the version of `package.json` on the release commit, which must differ from `main`'s, and the commit's files must be the removed changesets, `CHANGELOG.md` and `package.json`, with nothing else but removed changesets.
4. Commit `files-again/`, and wait for the same pull request to move to a new commit on it, with both changesets removed (`update`). The second changeset is a minor, so the title must change.
5. Commit the removal of the changesets, and wait for the pull request to be closed, not merged, and its branch deleted (`close`). The close has no check of its own, so only the pull request and the branch are judged.
6. Cleanup, whatever happened and also on an interrupt: remove every scenario changeset still on `main`, and confirm that no release pull request is open.

A phase that fails leaves the later ones `not run`, with the reason. Waiting for the release pull request ends early when the bot's `Savvy Web` or `Release Pull Request` check on the commit concludes anything but `success`. When the bot titles a check `Superseded`, another push replaced the commit, and the phase says so.

`.github/workflows/integration.yml` puts every run in one concurrency group, `integration`, with `cancel-in-progress: false`, so two workflow runs never commit to `main` at the same time: a later one waits, and GitHub keeps only the newest waiting run. A local run is outside that group, so do not start one while the workflow runs.

## Pushing again

An active `checks` phase may take `again: { "commitMessage": ..., "expect": ... }`. Once the first commit passes, the runner commits on top of it the same tree, or that tree with the files of `files-again/` when the scenario has them, through the API with the same signoff rule, moves the pull request's branch to it, and waits for and judges that commit's checks the same way. If the first commit fails, the second is not pushed and the report says it was not run. A second commit that gets no checks fails. In the report its rows and lines are labelled `checks (again)`, and in the JSON they are under the phase's `again`.

## Pushing while the first commit runs

An `again` with `whileRunning`, a non-empty list of check names, does not wait for the first commit to pass:

```json
{
 "_tag": "active",
 "again": {
  "commitMessage": "docs: reword the scenario note",
  "whileRunning": ["Test 1", "Test 2"],
  "expect": { "checks": { "Savvy Web": "success" }, "sameRun": ["Test 1", "Test 2"] }
 }
}
```

The runner reads the first commit's checks until every named one is `in_progress` at once, then moves the branch to the second commit. The phase fails, nothing is pushed and the second commit is reported as not run when a named check completes first, or when they are not all in progress by the deadline.

The first commit is superseded, so it is never judged: such a phase takes no `expect` of its own, and a scenario file that has one fails to load. Its report has no rows for that commit, only a line saying it was not judged and which checks were running at the push, and in the JSON an empty `expectations` with those names in `superseded`. The phase's verdict is the second commit's.

The second commit's `expect` may then take `sameRun`, a list of check names. Each must have a details URL naming the same Actions run as that check's did on the first commit, as read just before the push. A details URL that is missing or names no run, on either commit, fails. A reused check also links the earlier run, so pair `sameRun` with `notTitles` `Passed earlier` to prove a run was followed. `sameRun` without `whileRunning` fails to load.

## Expectations

`checks` maps each check run name to the conclusion it must reach. Two optional maps judge the title of a check's output:

- `titles`: the exact title the check must have. A missing title fails.
- `notTitles`: a title the check must not have. It holds only for a completed check run.

`monorepo-reuse` uses both. The bot completes the checks of a lane it did not start with `success` and the title `Passed earlier`, so on the second push `Build`, `Test 1` and `Test 2` must have that title, and the Quality checks (`PR Title`, `Conventional Commits`, `DCO`, `Markdown`, `Code Quality`), which always really run, must not.

## Several lanes

`monorepo-following`, `monorepo-green`, `monorepo-reuse` and `monorepo-ignored` are the scenarios for a run split into lanes. Their repository, `savvy-web/silk-integration`, has the `npm-library@1` recipe with two test shards in the staging console, so the bot starts one `silk.yml` run each for the quality checks, the build and each shard. If the recipe's shard count changes, change the `Test` checks all four scenarios name with it.

That recipe also has `ignore: ["docs/**"]` in the staging console, and `monorepo-ignored` and `monorepo-following` rely on it: without it, their second commit runs every lane again and the scenarios fail. `monorepo-ignored` expects what `monorepo-reuse` expects, but its second commit rewrites `docs/scenario.md`. `monorepo-reuse` proves only that a commit of the same files reuses the earlier lanes; `monorepo-ignored` proves that a commit changing only ignored Markdown does too.

`monorepo-following` pushes that change while the tests still run, and proves the bot lets those runs finish: the second commit's `Test` checks follow the first commit's runs and take their result. Its first commit adds one test file per shard that sleeps 90 seconds, so both shards are still running at the push. Vitest splits the files into shards in the order of the SHA-1 of their paths across the whole repository. The numbers in the two names are chosen for those hashes: `pkgs/orphan/__test__/slow-scenario-1646.test.ts` hashes `00002d…`, so it sorts first and stays in shard 1, and `pkgs/standalone/__test__/slow-scenario-319.test.ts` hashes `fffe63…`, so it sorts last and stays in shard 2, whatever test files the repository gains. Renaming or moving either file changes its hash. After doing so, or changing how the repository runs its tests, check that each shard still gets a slow one, with the overlay copied into a clone:

```bash
pnpm exec vitest list --filesOnly --shard=1/2
pnpm exec vitest list --filesOnly --shard=2/2
```

## The allowlist

The test repositories share the savvy-web org with real repositories, so the runner acts only on the repositories in `src/repos.ts`:

- `savvy-web/silk-integration`
- `savvy-web/silk-scenario-single`
- `savvy-web/silk-scenario-private`
- `savvy-web/silk-scenario-failures`

A scenario naming any other repository fails to load, before any API call. Adding a test repository means adding it there in a reviewed change.

## Adding a scenario

1. Create `scenarios/<name>/scenario.json`. Its `name` must equal the directory name.
2. Put the files the run's commit should add under `scenarios/<name>/files/`.
3. List the bot's check runs with the conclusion each must reach. Include `Savvy Web`, the bot's overall check.
4. Add the name to the list in `__test__/scenarios.test.ts`.

## Running it

In CI, `.github/workflows/integration.yml` runs every scenario:

- on demand, with an optional list of names;
- on every push to `dev`;
- after each staging deploy of the bot.

Locally, set the runner App's credentials and the staging bot App's id:

```bash
export SILK_RUNNER_APP_ID=...
export SILK_RUNNER_PRIVATE_KEY="$(cat runner.pem)"
export SILK_BOT_APP_ID=...
pnpm --filter @integration/silk run scenarios list
pnpm --filter @integration/silk run scenarios run single-green --report report.json
```

`run` with no names runs every scenario.

## Reading the report

The markdown report has a table per scenario, with one row per expected or unexpected check run: what was expected, what was observed, and whether it matched. Pending phases, any check that needed the extra time (with how long after `Savvy Web` it took), a `Savvy Web` check that was put back to in progress and the cleanup outcome follow as lines. `--report` writes the same report as JSON, and CI uploads it as the `integration-report` artifact.
