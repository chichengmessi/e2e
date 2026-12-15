---
'@e2e-dev/bidi': patch
---

Fix `app.open()` and `screen.navigate()` leaving a blank tab behind when the first navigation times out. The next navigation can open a fresh tab.
