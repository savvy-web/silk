---
"@savvy-web/silk-engine": patch
---

## Bug Fixes

* A bundle that includes `@savvy-web/silk-engine`, such as a GitHub Action's committed `dist`, no longer gets a raw NUL byte from it, so `savvy lint text` accepts the bundle
