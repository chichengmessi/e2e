---
'@e2e-dev/dom': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright.

In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.

Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `offTree` to exclude nodes outside the accessibility tree from role queries. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).
