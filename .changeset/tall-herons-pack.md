---
"@savvy-web/silk-action": patch
---

## Features

### Packing a release

The plan contract describes packing and publishing a release: an artifact of source `packages`, a `publish` section, and the hosted `packages.json` schema of the index of a packed release.

An artifact of source `packages` now packs. Each package the plan lists is packed with the npm the plan pins, and its tarball, SBOM, API model and documentation bundle are uploaded as one artifact, with their index in a second one named `<name>-index`. A package that cannot be packed is named with its reason in the result and the job summary, and nothing is uploaded. With `dryRun` the packages are packed and checked against their registries, and none is uploaded. That check includes the versions a package requires from outside the release: one that is not on the registry fails the package with `dependency-missing`.
