---
"@savvy-web/ai-plugins": patch
---

## Bug Fixes

The `.repos` Bash guard no longer denies a command that writes outside `.repos/` and only reads inside it, such as `sed -i '' 's/a/b/' packages/x.ts && sed -n '1,20p' .repos/effect/src/Schema.ts`. Its quoted-prose pass now pairs each quote with its own closing quote, so the empty `''` suffix of BSD `sed -i` no longer fuses two commands into one. A write whose own target is under `.repos/` is still denied.
