---
"@savvy-web/silk-core": patch
---

## Bug Fixes

- A long link in the last paragraph of a commit message no longer fails the commit rules. A line that holds a URL is not measured against the footer's length limit, and a link on a line of its own is no longer read as a footer.
