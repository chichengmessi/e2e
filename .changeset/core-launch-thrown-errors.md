---
'@e2e-dev/core': patch
---

Fix errors thrown by a `launch()` context after it opens keeping unredacted data. They are now rebuilt like opening errors: redacted, with their `code`, message, and stack, and without the raw `cause`, `AggregateError` errors, or extra properties.
