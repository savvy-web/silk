---
"@savvy-web/pnpm-plugin-silk": patch
"@savvy-web/silk": patch
"@savvy-web/cli": patch
---

## Maintenance

- The `lint` catalog pins `@biomejs/biome` at 2.6.11, up from 2.6.9.
- The shipped Biome preset (`@savvy-web/silk/biome`) and `savvy lint` expect Biome 2.6.11. A repository's `biome.json` `$schema` moves to 2.6.11 on its next `savvy init`.
