---
"@savvy-web/cli": patch
"@savvy-web/mcp": patch
---

## Other

Effect 4.2.2 changes what both front ends answer.

* `savvy --help` prints the default of a flag or argument that has one, and a word with a single dash that names no flag, such as `-verbose`, is now an error.
* `savvy-mcp` refuses a request with a malformed id or without `"jsonrpc": "2.0"`, answers a line that is not UTF-8 with a parse error, and exits 1 when it can no longer write to stdout.
