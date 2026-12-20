---
"@savvy-web/ai-plugins": patch
---

## Bug Fixes

* The `savvy-mcp` launcher's fallback now always runs the `@savvy-web/mcp` release that shipped with the plugin. A release could leave it pointing at a version that was never published, so the server failed to start on GitHub Copilot and in projects without `@savvy-web/silk` installed.
