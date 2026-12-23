---
"@savvy-web/silk-action": minor
---

## Features

### The job's token for one operation

A `run` operation with `githubToken: true` gets the `token` input, the job's token by default, as `GITHUB_TOKEN`. The action gives it to nothing else in the plan.

### Upload what a plan changed

A plan with `artifacts` uploads everything that differs from the checked-out commit once every operation has succeeded, as one `changes.json` document. The result's `artifacts` names each upload with its id, SHA-256 and size. A change the document cannot hold exactly, such as a symbolic link or a file that is not UTF-8, fails the job. The document holds file content, so anyone who can read the run's artifacts can read it.

### One contract label, 6.0

The action is in a soft launch and its contract is not versioned yet. The plan, event, result, changes and config documents are all labelled `6.0` and change in place until the public announcement. The action sends plan version `1.0` and reads plans labelled `6.0` only. This replaces the `6.1` documents and plan version `1.1` of release 6.1.0: label plans `6.0`, and validate events and results against `schemas/6.0/action.json`.
