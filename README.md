# sentinel-node

In-process error capture for Node.js services. Emits **structured, source-mapped stack frames** to
[sentinel](../sentinel-jvm), which fingerprints, deduplicates, classifies and forwards real defects
to a fixer agent.

Zero runtime dependencies.

---

## Why this exists instead of the OpenTelemetry log bridge

On the JVM, the OTel agent instruments logback and hands sentinel a complete `printStackTrace()`
string. Parsing it is annoying but lossless, so `sentinel-jvm` does exactly that.

Node is not the same situation, in three ways that all matter:

**1. The OTel bridge drops the error.** `@opentelemetry/winston-transport` does not serialise
`Error` objects — their properties are non-enumerable, so `JSON.stringify(err)` returns `'{}'` and
the log record arrives with nothing usable on it.
([opentelemetry-js-contrib#2443](https://github.com/open-telemetry/opentelemetry-js-contrib/issues/2443),
open since September 2024.)

**2. `err.stack` has no cause chain.** In Java the whole chain is in the string. In V8, `err.stack`
is *only that error* — `err.cause` is a separate live object that never appears in it. Sentinel
fingerprints on the **root cause**, so anything reading `exception.stacktrace` off an OTLP record
gets the wrong answer for every wrapped error.

**3. Compiled coordinates are useless to a fixer agent.** An agent that clones the repo cannot act
on `dist/order-service.js:88`. It needs `src/order-service.ts:52`.

Capturing in-process fixes all three, and does something no out-of-process design can: it sees
**unhandled promise rejections**, the characteristic Node production failure that no logger ever
records.

The result is that the Node path is *higher* fidelity than the JVM one — it reads live objects
instead of reverse-engineering a formatted string.

---

## Quick start

```bash
npm install sentinel-node
```

```bash
NODE_OPTIONS="--enable-source-maps --require sentinel-node/register" \
SENTINEL_ENDPOINT=http://sentinel-host:8080/v1/errors \
SENTINEL_SERVICE_NAME=orders-api \
SENTINEL_SERVICE_VERSION=2.1.0 \
node dist/app.js
```

That is the whole integration — no code change. `--require` is Node's `-javaagent`.

> **`--enable-source-maps` is load-bearing on TypeScript.** Without it Node never loads the maps,
> `findSourceMap()` returns undefined, and every reported location points into `dist/`. Verified on
> Node 24: the flag does **not** suppress a custom `Error.prepareStackTrace` — that was an old
> limitation and it is fixed, so structured frames and source-mapped positions work together.

For handled errors, the `catch`-block case:

```ts
import { captureError } from 'sentinel-node';

try {
  await chargeCard(order);
} catch (err) {
  captureError(err, { orderId: order.id });
}
```

### Configuration

| Variable | Default | Notes |
|---|---|---|
| `SENTINEL_ENDPOINT` | — | Unset means capture-only, no delivery |
| `SENTINEL_SERVICE_NAME` | `unknown-service` | |
| `SENTINEL_SERVICE_VERSION` | `0.0.0` | Use the git SHA when you have one |
| `SENTINEL_APPLICATION_ROOTS` | `process.cwd()` | Comma-separated |
| `SENTINEL_CAPTURE_UNHANDLED` | `true` | `false` disables the process handlers |

Note there is no equivalent of sentinel-jvm's `SENTINEL_APPLICATIONPACKAGES`. Node gives absolute
paths, so "not `node_modules`, not `node:`" is a structural test rather than a hand-maintained
prefix list — the setting that most easily wrecks fingerprint quality on the JVM simply does not
exist here.

---

## What gets sent

```jsonc
{
  "service": { "name": "orders-api", "version": "2.1.0" },
  "runtime": { "language": "nodejs", "version": "v24.12.0", "pid": 4711 },
  "error": {
    "mechanism": "unhandledRejection",       // | uncaughtException | handled
    "timestamp": "2026-08-03T…",
    "chain": [                               // outermost first
      { "type": "Error", "message": "could not load order 88213", "code": null,
        "suppressed": false, "frames": [ /* … */ ] },
      { "type": "Error", "message": "connect ECONNREFUSED 127.0.0.1:5432",
        "code": "ECONNREFUSED", "suppressed": false,
        "frames": [
          { "declaringClass": null, "method": "loadOrder",
            "file": "/app/src/order-service.ts", "line": 9, "column": 17,
            "applicationCode": true, "native": false, "sourceMapped": true }
        ] }
    ],
    "context": { "orderId": "88213" }
  }
}
```

`Frame` and `ExceptionInfo` mirror sentinel's Java records deliberately, so the server consumes them
without a translation layer — and skips `parse/` entirely, since there is no string to parse.

`code` has no JVM equivalent. `ECONNREFUSED` / `ETIMEDOUT` / `ER_DUP_ENTRY` is a far better
classifier key than substring-matching an English message a library may reword at any release.

---

## Design notes

**Redaction happens server-side.** Sentinel already redacts before persisting and before the
webhook, and that single control point is worth more than two implementations that can disagree.
Nothing is stripped here.

**`Error.prepareStackTrace` is taken over cooperatively.** It is a single global slot that Sentry,
Datadog and `source-map-support` all want. This library stashes the CallSites and delegates
straight to whatever was already installed, leaving `err.stack` byte-identical. The remaining
hazard is one-directional — a library that installs *after* us and does not delegate will cut us
out — which is why `--require` matters.

**Crash semantics are preserved.** Registering a listener on `uncaughtException` or
`unhandledRejection` suppresses Node's default crash. Turning a fatal error into a limping process
would be a worse bug than anything this catches, so when no other listener exists the default is
reproduced: print the stack, exit 1.

**Delivery never throws.** Telemetry that can break the application it observes is worse than no
telemetry. Every failure path ends in a stderr line.

---

## Status

v0.1.0. Capture, chain walking, source mapping and HTTP JSON delivery are implemented and tested
(`npm test`, 11 tests). Verified end to end on Node 24: a TypeScript app with an unhandled
rejection delivers root cause `ECONNREFUSED` at `src/app.ts:9` with `sourceMapped: true`, and still
exits 1.

Not done yet:

- **Sentinel needs a `/v1/errors` endpoint** to receive this. Its current ingest is OTLP protobuf at
  `/v1/logs`; structured frames should bypass `parse/` and go straight to the fingerprinter.
- **No `trace_id` correlation.** If the service already runs OTel for traces, read the active span
  from `@opentelemetry/api` and attach it.
- **No batching.** One POST per error. Fine at current volume, and sentinel deduplicates on
  arrival, but a crash loop will be chatty.
- **Node classifier rules** — `ECONNREFUSED` → DEPENDENCY, `ER_DUP_ENTRY` → DATA, and so on — live
  server-side and are not written yet.
