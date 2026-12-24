# The release workflow

A repository that releases with Silk adds a second workflow, `.github/workflows/release.yml`. The bot dispatches it with a plan that only publishes (see [Publishing a release](./04-contract.md#publishing-a-release)). It is a variant of the repository's `silk.yml`.

## The file

Set `api-url` to the value in your `silk.yml`.

```yaml
# Publishes a release, planned and reported by the Savvy Web bot. The bot dispatches this workflow on the default
# branch with plan-id; savvy-web/silk fetches that plan, publishes the packed files and reports each package.
name: release
# The bot finds its run by the plan id at the end of this name.
run-name: ${{ inputs.title && format('{0} · {1}', inputs.title, inputs.plan-id) || inputs.plan-id }}

on:
  workflow_dispatch:
    inputs:
      plan-id:
        description: Plan id assigned by the Savvy Web App
        required: true
        type: string
      title:
        description: What the run does, shown before the plan id in its name
        type: string

permissions:
  contents: read

jobs:
  publish:
    name: Silk publish
    runs-on: ubuntu-latest
    environment: npm
    permissions:
      actions: read
      contents: read
      id-token: write
    steps:
      - uses: savvy-web/silk@v6
        with:
          plan-id: ${{ inputs.plan-id }}
          api-url: <the api-url of your silk.yml>
```

## How it differs from silk.yml

| Difference | Why |
| --- | --- |
| The job names `environment: npm`. | npm's trusted publisher names the environment, and the bot gives a publish plan only to a run that has it. |
| The job has `actions: read`. | The action downloads the packed files of an earlier run with the job's token. |
| There is no `concurrency`. | A newer run must not cancel a publish half way. |
| `runs-on` is `ubuntu-latest`, and there is no `runner` input. | npm accepts trusted publishing from GitHub's hosted runners only. GitHub refuses a dispatch that carries an input the file does not declare. |

`contents: read` and `id-token: write` are as in `silk.yml`. It is started only by `workflow_dispatch`, as `silk.yml` is. Do not add another trigger.

## The environment

Create an environment named `npm` in the repository's settings. Let only the default branch deploy to it. It needs no secrets.

## The npm side

Each published package needs a trusted publisher on npm that names:

- this repository,
- the workflow file `release.yml`,
- the environment `npm`,
- permission to publish.

A package's first version cannot be relied on to publish this way. Publish it once by hand, then add the trusted publisher.

The action reads no npm token.

## Another registry

A registry that takes the job's identity as its credential is listed in the workflow, never in the plan. Add the input to the step. For Savvy Web's registry:

```yaml
        with:
          plan-id: ${{ inputs.plan-id }}
          api-url: <the api-url of your silk.yml>
          identity-registries: |
            https://registry.savvyweb.systems/npm/~savvy/ = https://registry.savvyweb.systems
```

The registry has to trust this workflow for the package names. That is set on the registry, not here. The line's rules are under [the `identity-registries` input](./04-contract.md#the-identity-registries-input).
