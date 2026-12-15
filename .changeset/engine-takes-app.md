---
'e2e': minor
'@e2e-dev/core': minor
'@e2e-dev/web': minor
'@e2e-dev/bidi': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Move the app under test from the target's `app` into the engine factory, and move `command`, `readyUrl`, `identity`, and `environment` onto the target itself.

#### Migration

```diff
  targets: [{
-   engine: web({ viewport }),
-   app: {
-     url: 'http://127.0.0.1:0',
-     command: { executable: 'pnpm', args: ['dev', '--port', '{port}'] },
-     identity: 'shop',
-   },
+   engine: web({ viewport, app: { url: 'http://127.0.0.1:3000' } }),
+   command: { executable: 'pnpm', args: ['dev', '--port', '3000'] },
+   readyUrl: 'http://127.0.0.1:3000',
+   identity: 'shop',
  }],
```

- **Engine factories**: `web({ app: { url, basicAuth, permissions } })`, `mobile({ platform, app: { bundleId, appPath, launchArguments, permissions, linkBase } })`, `desktop({ app: { bundleId, appPath, launchArguments } })`, and `electron({ app: { appPath, launchArguments } })`. A target with an `app` key fails with `INVALID_CONFIG` and names the factory to move it to.
- **`readyUrl`**: required beside `command`, as an http(s) URL; it no longer defaults to the app URL. A `readyUrl` without `command` is `INVALID_CONFIG`.
- **Ports**: port `0` and `{port}` expansion are gone. Use a fixed port, or reserve one in a service and pass it through an `env` function.
- **`environment`**: defaults to `test` and is no longer inferred from the app's host. Set `environment: 'staging'` or `'production'` on a target that runs against a deployed app.
- **`app.basicAuth.password`**: takes a plain string, not `secrets.get()`. Declare the same value in `secrets` (or `launch(engine, { secrets })`) to redact it.
- **Replay cache and sessions**: entries key on the target's `identity`, else the origin and base path of the engine's URL. Device and desktop targets no longer key on the bundle id or build path, so recordings made before this release miss once.
- **`@e2e-dev/core`**: `launch()` and `prepare()` take `identity` and `environment` in place of `app`: `launch(web({ app: { url } }))`.
- **`e2e mcp`**: `open_session` has no `app` argument. Pass the app in the engine's options: `{engine: {package: "@e2e-dev/web", options: {app: {url}}}}`.
- **Reports**: target records no longer carry `baseOrigin`.

See [The app under test](https://e2e.com/docs/reference/config#the-app-under-test).
