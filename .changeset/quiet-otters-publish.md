---
"@savvy-web/silk-action": minor
---

## Features

The action now runs a plan with `publish`: it downloads the artifact an earlier run packed, checks each tarball against the plan's digest, and publishes to each registry with the npm the plan pins, as `latest` and through trusted publishing. A version that is already there with the same digest is left alone, and each package is reported as it finishes. The job needs `id-token: write`, the `token` input, and, for a private repository, `actions: read`.

A version lower than the registry's `latest` is refused, as npm refuses it, and a package whose built manifest sets `publishConfig.tag` is not packed.

A new input, `identity-registries`, lists the registries a publish gives the job's identity to, one `<registry URL> = <audience>` per line. For a listed registry the action mints the job's identity token for the audience, masks it, and publishes with it as the credential. Any other registry but npm's own gets neither that nor trusted publishing, and a line naming npm's own registry is refused. On a listed registry the action itself refuses a version lower than `latest`, because npm cannot read the registry with that credential to check.

## Dependencies

| Dependency | Type | Action | From | To |
| --- | --- | --- | --- | --- |
| @effected/http | dependency | added | — | 0.1.2 |
| @effected/semver | dependency | added | — | 0.26.0 |
