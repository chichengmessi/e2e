---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the replay cache saving or keeping an `agent.act()` recording when the only passing check started before the action finished.
