---
'@e2e-dev/web': minor
---

**Breaking:** `web()` now drives Chromium directly over CDP instead of through Playwright, so `surfaceOf(context)` returns `undefined` for Chromium contexts. Firefox and WebKit still run on Playwright. Code that drives Playwright's `Page` or `BrowserContext` directly needs `browser: 'firefox'` or `'webkit'`. See [surfaceOf](https://e2e.com/docs/reference/web#surfaceof).
