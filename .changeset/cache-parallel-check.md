---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the agent cache saving an `agent.act()` recording when the only check that passed ran beside it, before the step finished.
