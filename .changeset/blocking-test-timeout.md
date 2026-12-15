---
'e2e': patch
---

Fix `timeout` and `cleanupTimeout` letting a test, hook or fixture teardown pass after blocking the event loop past its deadline.
