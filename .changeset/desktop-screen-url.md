---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `context.screens({ url })` and `context.waitForScreen({ url })` matching window labels as URLs. URL filters now match only on engines that provide `screen.url()`.
