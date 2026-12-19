---
"@savvy-web/pnpm-plugin-silk": patch
---

## Bug Fixes

- The plugin now builds on rolldown-pnpm-config 4.3.0, whose hook is bundled into the published pnpmfile. A setting the plugin manages now applies even where pnpm would otherwise hand the hook its own default for that key. A key the repository sets itself, in `pnpm-workspace.yaml`, the global `config.yaml` or a `pnpm_config_*` variable, still wins.
- The managed `publicHoistPattern` list now replaces pnpm's default list instead of adding to it.
