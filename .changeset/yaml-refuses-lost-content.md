---
"@savvy-web/cli": patch
"@savvy-web/silk": patch
"@savvy-web/silk-engine": patch
---

## Bug Fixes

A YAML document that lost content when it was read is now an error. A file with a second root node, such as an indented `a: 1` followed by `b: 2` in the first column, was formatted down to `b: 2`. The lint-staged YAML handler now reports it as invalid YAML, `savvy lint fmt yaml` leaves it unchanged, and `savvy lint fmt pnpm-workspace` fails on such a `pnpm-workspace.yaml`.
