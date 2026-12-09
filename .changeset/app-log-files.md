---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Keep what `app.logs` and `app.errors` captured as a file per context, `logs/default.jsonl` and `logs/<name>.jsonl` under each attempt's results directory: one JSON object per line, redacted with the secrets the attempt knows when it ends. The report lists each file as a `log` artifact, the trace page links it, and the HTML reporter embeds it as `application/x-ndjson`.

A serial group member's cleanup failure now fails the group attempt's cleanup, and the run, as an ordinary test's does.
