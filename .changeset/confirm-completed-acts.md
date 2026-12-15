---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the replay cache confirming an `agent.act()` recording before the action finishes.
In standalone `launch()` contexts, a caught agent failure now drops only completed, unconfirmed actions and lets later checks confirm actions still running.
