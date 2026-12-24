---
"@savvy-web/silk-action": patch
---

## Features

The plan contract now describes packing and publishing a release: an artifact of source `packages`, a `publish` section, and the hosted `packages.json` schema of the index of a packed release. The action does not run either yet: a plan with a `packages` source fails its artifacts phase, and a plan with `publish` fails its publish phase.
