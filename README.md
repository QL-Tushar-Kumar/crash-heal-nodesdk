# crash-heal-nodesdk

In-process error capture and deduplication for Node.js services. Captures **structured,
source-mapped stack frames**, groups them by fingerprint, and sends **one report per defect** to
whatever webhook URL you point it at.

Zero runtime dependencies. There is no collector and no server to run: the grouping happens inside
the application process, so what leaves a pod is already deduplicated. A receiver finishes the job
with a single upsert on `fingerprint` — see [Deduplication](#deduplication) for what does and does
not survive a per-process gate, and [`demo/receiver.js`](demo/receiver.js) for the whole of it in
forty lines.

```bash
docker compose up -d --build && ./demo.sh   # a service that fails on purpose, and a receiver
```

---

## Why this exists instead of the OpenTelemetry log bridge

On the JVM, the OTel agent instruments logback and hands a collector a complete `printStackTrace()`
string. Parsing it is annoying but lossless, so the JVM path does exactly that.

Node is not the same situation, in three ways that all matter:

**1. The OTel bridge drops the error.** `@opentelemetry/winston-transport` does not serialise
`Error` objects — their properties are non-enumerable, so `JSON.stringify(err)` returns `'{}'` and
the log record arrives with nothing usable on it.
([opentelemetry-js-contrib#2443](https://github.com/open-telemetry/opentelemetry-js-contrib/issues/2443),
open since September 2024.)

**2. `err.stack` has no cause chain.** In Java the whole chain is in the string. In V8, `err.stack`
is *only that error* — `err.cause` is a separate live object that never appears in it. The
fingerprint is built on the **root cause**, so anything reading `exception.stacktrace` gets the
wrong answer for every wrapped error. Measured against `@opentelemetry/sdk-trace-node`: an error wrapping an
`ECONNREFUSED` cause produced an `exception.stacktrace` containing no trace of the cause at all.

**3. The error's own properties are dropped.** `span.recordException()` emits exactly three
attributes — `exception.type`, `exception.message`, `exception.stacktrace`. An ENOENT's `path`,
`syscall` and `errno`, a pg violation's `constraint`, a Zod error's `issues` are all discarded, or
survive only as prose inside the message.

Capturing in-process fixes all three, and does something no out-of-process design can: it sees
**unhandled promise rejections**, the characteristic Node production failure that no logger ever
records.

**What OTel does handle**, and this library does not claim otherwise: with `--enable-source-maps`,
Node rewrites `err.stack` itself, so OTel's `exception.stacktrace` *does* carry original TypeScript
positions. The remaining gap there is that it is a string to be parsed rather than structured
frames, and it carries no source text. OTel is also better at everything around the error —
`trace_id` correlation, HTTP route and `db.statement` from auto-instrumentation, k8s and container
resource detection. The two are complementary; see "Relationship to OpenTelemetry" below.

The result is that the Node path is *higher* fidelity than the JVM one — it reads live objects
instead of reverse-engineering a formatted string.

---

## Quick start

```bash
npm install crash-heal-nodesdk
```

```bash
NODE_OPTIONS="--enable-source-maps --require crash-heal-nodesdk/register" \
CRASH_HEAL_WEBHOOK_URL=https://your-webhook \
CRASH_HEAL_API_KEY=<projectId>.<secret> \
CRASH_HEAL_SERVICE_NAME=orders-api \
CRASH_HEAL_REPOSITORY=https://github.com/you/orders-api \
node dist/app.js
```

That is the whole integration — no code change. `--require` is Node's `-javaagent`.

Everything else is optional and defaulted:

| Variable | Default | |
|---|---|---|
| `CRASH_HEAL_DEDUP` | on | `false` reports every occurrence |
| `CRASH_HEAL_DEDUP_COOLDOWN_MS` | `900000` | how long a reported defect stays suppressed |
| `CRASH_HEAL_DEDUP_MAX_ENTRIES` | `500` | fingerprints tracked before LRU eviction |
| `CRASH_HEAL_SPOOL_DIR` | OS temp | where a fatal error is written so it outlives the process |
| `CRASH_HEAL_COMMIT` | — | git SHA; identifies exactly the code that failed |
| `CRASH_HEAL_CAPTURE_UNHANDLED` | on | `false` skips the process-level handlers |
| `CRASH_HEAL_APPLICATION_ROOTS` | `cwd` | comma-separated dirs that count as your code |

> **`--enable-source-maps` is load-bearing on TypeScript.** Without it Node never loads the maps,
> `findSourceMap()` returns undefined, and every reported location points into `dist/`. Verified on
> Node 24: the flag does **not** suppress a custom `Error.prepareStackTrace` — that was an old
> limitation and it is fixed, so structured frames and source-mapped positions work together.

For handled errors, the `catch`-block case:

```ts
import { captureError } from 'crash-heal-nodesdk';

try {
  await chargeCard(order);
} catch (err) {
  captureError(err, { orderId: order.id });
}
```

### Configuration

| Variable | Default | Notes |
|---|---|---|
| `CRASH_HEAL_WEBHOOK_URL` | — | The webhook URL reports are POSTed to. Unset means capture-only, no delivery |
| `CRASH_HEAL_API_KEY` | — | Sent as `X-Api-Key`. Omitted from the request when unset |
| `CRASH_HEAL_SERVICE_NAME` | `unknown-service` | |
| `CRASH_HEAL_SERVICE_VERSION` | `0.0.0` | |
| `CRASH_HEAL_REPOSITORY` | — | What the fixer agent clones. Also where `repoName`/`repoOwner` are parsed from, for a GitHub URL |
| `CRASH_HEAL_REPO_NAME`, `CRASH_HEAL_REPO_OWNER` | parsed from `CRASH_HEAL_REPOSITORY` | Set explicitly when the remote isn't GitHub, or isn't a URL the parser recognises |
| `CRASH_HEAL_COMMIT` | `GIT_COMMIT` | Git SHA of the running build. See **Provenance** below. |
| `CRASH_HEAL_BRANCH` | `BRANCH_NAME`, `GIT_BRANCH` | Branch the build came from |
| `CRASH_HEAL_ENVIRONMENT` | — | `production`, `staging`, … |
| `CRASH_HEAL_APPLICATION_ROOTS` | `process.cwd()` | Comma-separated. Application paths are reported relative to these. |
| `CRASH_HEAL_CAPTURE_UNHANDLED` | `true` | `false` disables the process handlers |
| `CRASH_HEAL_SPOOL_DIR` | OS temp dir | Where crash reports wait for the next start. **Use a volume that outlives the container.** |

### Provenance — where a fix branch gets cut from

These fields answer "which code is this, and where do I branch from" — sent both flattened at the
top level, for a receiver whose ingest API expects exactly that, and nested under `service`, which
is where this library has always put them:

```jsonc
{
  "repoName": "orders-api", "repoOwner": "you",
  "commitHash": "9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d",
  "branchName": "main",

  "service": {
    "name": "orders-api", "version": "2.1.0",
    "repository": "https://github.com/you/orders-api",
    "commit": "9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d",
    "branch": "main",
    "instance": "orders-api-7d4f9c8b5-x2kqp"      // pod name; HOSTNAME by default
  }
}
```

`repoName`/`repoOwner` are parsed out of `CRASH_HEAL_REPOSITORY` when it's a GitHub URL — set
`CRASH_HEAL_REPO_NAME`/`CRASH_HEAL_REPO_OWNER` directly for anything the parser doesn't recognise
(GitLab, Bitbucket, a self-hosted remote).

**The commit is the load-bearing one.** By the time an agent reacts, the branch head has usually
moved — branching from the head means fixing code that is not what crashed, against line numbers
that no longer match the frames in the report. Check out the SHA, cut the fix branch from there,
target the PR at `branchName`/`branch`.

Set them from whatever your pipeline exports. Jenkins:

```groovy
environment {
  CRASH_HEAL_COMMIT = "${env.GIT_COMMIT}"
  CRASH_HEAL_BRANCH = "${env.BRANCH_NAME}"     // or GIT_BRANCH
}
```

`BRANCH_NAME` and `GIT_BRANCH` are also read directly if you already forward them, so a deployment
template that passes them through needs no extra wiring. Two things to know:

- These exist during the **build**, not inside the running container. Whatever deploys the image has
  to pass them into the container environment under one name or the other.
- The Jenkins git plugin sets `GIT_BRANCH` to a remote-tracking ref (`origin/main`), which is not a
  branch a PR can target, so a leading `origin/` is stripped. Nothing else is touched — `feature/x`
  keeps its slash.

None of it enters the fingerprint. If it did, the same defect would claim separately per branch and
per deploy, and you would get a fresh webhook for a known bug every release. There is a test on that
input set rather than a comment.

Note there is no equivalent of the JVM server's `SENTINEL_APPLICATIONPACKAGES`. Node gives absolute
paths, so "not `node_modules`, not `node:`" is a structural test rather than a hand-maintained
prefix list — the setting that most easily wrecks fingerprint quality on the JVM simply does not
exist here.

---

## What gets sent

The built-in HTTP transport POSTs a payload that is the union of two shapes, not a choice between
them: the flat, single-exception fields a typical ingest API expects, and the full structured
capture this library has always produced. A receiver that only reads the first half loses nothing
by ignoring the rest.

```jsonc
{
  // Flat, single-exception fields — what a typical ingest API wants.
  "repoName": "orders-api", "repoOwner": "you",
  "errorMessage": "ENOENT: no such file or directory, open '/app/config/production.json'",
  "exceptionType": "Error",
  "stackTrace": [                          // innermost (crash location) first
    { "fileName": "src/config.ts", "lineNumber": 7, "functionName": "loadConfig" }
  ],
  "rawTrace": "Error: order-service failed to start\nCaused by: Error: ENOENT: …\n    at loadConfig (src/config.ts:7)",
  "occurredAt": "2026-08-03T…",
  "commitHash": "9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d",
  "branchName": "main",

  // Everything this library captures beyond that. Kept rather than dropped: an unknown field
  // costs nothing to ignore, and this is the only place some of it is ever recorded.
  "service": { "name": "orders-api", "version": "2.1.0" },
  "runtime": { "language": "nodejs", "version": "v24.12.0", "pid": 4711 },
  "fingerprint": "aac734ec6c4e31ca",
  "fingerprintInputs": ["Error", "Order <NUM> not found", "src/orders.js#loadOrder:41"],
  "dedup": { "occurrences": 1, "suppressed": 0, "firstSeen": "…", "lastSeen": "…" },
  "error": {
    "mechanism": "unhandledRejection",       // | uncaughtException | handled
    "timestamp": "2026-08-03T…",
    "chain": [                               // outermost first, full detail on every link
      { "type": "Error", "message": "order-service failed to start",
        "code": null, "properties": {}, "suppressed": false, "frames": [ /* … */ ] },
      { "type": "Error", "message": "ENOENT: no such file or directory, open '/app/config/production.json'",
        "code": "ENOENT",
        "properties": { "errno": "-2", "syscall": "open", "path": "/app/config/production.json" },
        "suppressed": false,
        "frames": [
          { "method": "loadConfig", "declaringClass": null,
            "file": "src/config.ts", "line": 7, "column": 15,
            "applicationCode": true, "native": false, "sourceMapped": true,
            "async": false, "package": null,
            "codeFrame": { "start": 4, "target": 7,
              "lines": ["", "function loadConfig(): Config {", "  // …",
                        "  const raw = readFileSync('/app/config/production.json', 'utf8');", "…"] } }
        ] }
    ],
    "context": { "orderId": "88213" }
  }
}
```

`errorMessage`/`exceptionType`/`stackTrace` describe the **root cause** — the same link the
fingerprint is built on — since a typical ingest API has one slot for one exception, not a chain.
The full chain is still there twice over: as text in `rawTrace` (`printStackTrace()`-style,
`Caused by:` and all) and structured in `error.chain`, for whoever wants to parse rather than read
it. `X-Api-Key` carries `CRASH_HEAL_API_KEY` as a header rather than a body field.

`dedup.suppressed` is what lets a receiver that reads it reconstruct true occurrence volume rather
than just counting reports: `1 + suppressed` recovers what a cooldown caught and dropped in-process
between this report and the last one — see [`demo/receiver.js`](demo/receiver.js) for it done in
practice. `fingerprint` is the grouping key this library already computed; a receiver that computes
its own key server-side can ignore it, or use it directly and skip recomputing one.

Everything under `error.chain` is the full structured capture. Five fields carry most of that
value, and four of them have no JVM equivalent:

**`properties`** — every non-standard own property of the error, flattened to dotted keys. This is
the largest difference from the JVM. A Java exception is only `(type, message, cause, stack)`; a
Node error is an ordinary object, and the ecosystem hangs the actionable detail off it — `path` on
ENOENT, `address`/`port` on ECONNREFUSED, `constraint`/`table` on a pg violation, `issues` on a Zod
failure. It is captured generically rather than per-library, so a library this code has never heard
of still produces useful output.

**`async`** — V8's `CallSite.isAsync()`: this frame was reconstructed by linking across an `await`
rather than walked off the live stack. It matters because such frames appear or vanish according to
how the *caller* was written, not according to what failed — `return await f()` gives V8 an await
point to link and the caller chain appears, a bare `return f()` has none and it does not. Measured on
Node 24, one defect reached through `await`, bare `return`, `.then`, `.catch`-and-rethrow,
`Promise.all` and `setTimeout` produced four different frame lists, which without this flag is four
fingerprints and four claims for one bug. This library excludes flagged frames from the fingerprint and
keeps them in the report, where the fuller call path is worth reading.

**`codeFrame`** — the source around the throw site, on application frames only. Not merely a
convenience over cloning the repo: the deployed build and repository HEAD routinely differ, and
when they do the line number points at the wrong code *silently*. Lifted from the source map's
`sourcesContent` when present, so it works in a container that ships only `dist/`. Requires
`tsc --inlineSources`. Disable with `includeCodeFrames: false`.

**`package`** — which dependency a non-application frame belongs to, with its version. Whether the
throw site is your code or a dependency's is a fork in the fix strategy: edit a file, versus pin,
patch or upgrade.

Application paths are **relative to `applicationRoots`** — `src/config.ts`, not
`/app/src/config.ts`. The path is a fingerprint input, so an absolute one would bake the deployment
directory into the hash and group the same defect differently in a container than in a checkout. It
is also what the consumer needs: a fixer agent clones the repository, where `src/config.ts` exists
and `/app/src/config.ts` does not.

**`mechanism`** — `unhandledRejection` implies a fix pattern that does not exist in Java at all: a
missing `await` or a missing `.catch()`.

`Frame` and `ExceptionInfo` are flat, boring JSON on purpose. Nothing about the shape assumes a
particular receiver: it is what a stack trace looks like once it has been parsed, so a receiver
never has to reverse-engineer a formatted string.

---

## Web frameworks — read this, it is not optional

Process-level handlers miss route errors, because catching route errors is exactly what a web
framework is for. Measured against real versions:

| | sync throw | async throw | callback throw |
|---|---|---|---|
| Express 4 | ✗ framework caught it | ✓ | ✓ |
| **Express 5** | ✗ | **✗** | ✓ |

Express 5 forwards rejected promises to error middleware too, so on Express 5 the process handlers
see essentially nothing from your routes.

**One line fixes it**, registered after your routes:

```ts
import { expressErrorHandler } from 'crash-heal-nodesdk';

app.use(expressErrorHandler());   // Express 4 and 5, Connect, anything Connect-compatible
```

Measured on both current majors, with a wrapped ENOENT thrown from a route:

| | Express 5.2 | Express 4.22 | Express 4.22 + `express-async-errors` |
|---|---|---|---|
| sync route throw | ✅ | ✅ | ✅ |
| async route throw | ✅ | ⚠️ escapes to the process handler | ✅ |
| cause chain, ENOENT `path`, code frame | ✅ | sync routes only | ✅ |
| `http.route` context | ✅ | sync routes only | ✅ |

**On Express 4, add `express-async-errors`.** Without it an async handler's rejection never reaches
*any* error middleware — it becomes an unhandled rejection that crashes the process. That is
Express 4's own long-standing behaviour, not something this library introduces, and it is why that
package exists. Such errors are still captured, via the process handler and the crash spool, but
they arrive without request context and only on the next start.

```bash
npm i express-async-errors     # then: require('express-async-errors') before your routes
```

It re-throws onward via `next(error)`, so your own error page and status codes are unchanged. It
also attaches the request context — `http.route` as the *pattern* (`/orders/:id`, stable across
requests), `http.method`, and `x-request-id`. The query string is dropped deliberately: tokens live
there and this payload leaves the process.

### ESM and CommonJS

Both work, and the same package serves both. Verified on a `"type": "module"` project: named
imports, capture, request context, source-mapped app frames and code frames all behave identically.

```bash
node --require crash-heal-nodesdk/register app.js     # CommonJS
node --import  crash-heal-nodesdk/register app.mjs    # ESM (--require also works)
```

Note that ESM reports a frame's file as a `file://` URL where CommonJS reports a path. That is
normalised internally; without it an ESM service reports frames of which *none* are marked
application code, which reads as "capture is broken" with nothing to explain it. There is a test
pinning it.

### Other frameworks

Fastify and Koa ship too:

```ts
import { fastifyOnError, koaErrorListener } from 'crash-heal-nodesdk';

fastify.addHook('onError', fastifyOnError());   // Fastify 4 and 5
app.on('error', koaErrorListener());            // Koa
```

Anything else needs one line wherever that framework surfaces errors:

```ts
// NestJS — in an ExceptionFilter
catch(err: unknown) { captureError(err); throw err; }

// BullMQ and other job queues
worker.on('failed', (job, err) => captureError(err, { 'job.name': job?.name, 'job.id': job?.id }));
```

## Deduplication

On by default. Every occurrence is fingerprinted in-process and only the first of each is sent; the
rest are counted, not delivered.

```ts
init({
  dedup: {
    cooldownMs: 15 * 60 * 1000,  // re-report a still-firing defect this often. Default 15 min.
    maxEntries: 500,             // distinct fingerprints tracked before LRU eviction. Default 500.
  },
});

init({ dedup: false });          // report every occurrence
```

Measured on the bundled demo: **15 occurrences of 3 defects leave the pod as 3 POSTs.** Production
ratios are far higher — the volume in an error stream is overwhelmingly one defect repeating inside
one process, and that needs no coordination to suppress.

The fingerprint is `sha256(rootCauseType | normalizedMessage | top-5 application frames)`, truncated
to 16 hex chars. Business values never enter it: `Order 88213 not found` and `Order 90114 not found`
are one key. Vendor frames are excluded, so an Express upgrade does not re-fingerprint the codebase.
Frames V8 recovered across an `await` are excluded too — they appear or not according to how the
*caller* was written, which would otherwise split one defect in two.

**What a per-process gate cannot do**, and what therefore belongs at the receiver:

| | |
|---|---|
| Collapse across pods | N pods hitting one defect send N reports. Upsert on `fingerprint` at the receiver. |
| Survive a restart | A crash-looping pod re-reports every boot — exactly when volume is highest. `dedup.occurrences` and `firstSeen` let the receiver tell a re-report from a new defect. |
| Remember a fix was attempted | "A PR was opened for this key at v1.0.3 and it came back" is claim history, not dedup. |

`fingerprintInputs` carries the exact strings that produced the hash, so a receiver can recompute or
regroup without redeploying the fleet — the one real cost of hashing in the SDK rather than centrally.

The algorithm is a byte-identical port of the Java `fingerprint` package, verified against a
running server. A change to one is a change to both, or a mixed fleet splits one defect into two
claims. One known divergence: that implementation redacts before it normalises, so a message carrying a
detected secret hashes differently on the two sides.

## The demo

[`demo/`](demo/) is an ordinary Express service with real bugs left in it — a missing existence
check, an index into an empty array, a caught-and-logged JSON parse failure. It depends on the SDK
by relative path, so a change here is one `docker compose up --build` away from being exercised.

```bash
docker compose up -d --build && ./demo.sh
```

```
15 errors happened in the application
3 reports left the pod
the rest were counted and dropped in-process — no server involved

FINGERPRINT           N  PODS  ROOT CAUSE                 WHERE
--------------------------------------------------------------------------------------------
12207a8fe4478ea3     14     1  TypeError                  src/orders.js:19
1a79feb8c5afc8e6      1     1  TypeError                  src/orders.js:27
8c0e804a902cf056      1     1  SyntaxError                src/orders.js:45

16 occurrences accounted for, delivered in 4 reports, grouped into 3 defects
```

`N` is 14 rather than 1 because the count catches up: the first report leaves when exactly one
occurrence has happened, and the eleven behind it travel on the next one after the cooldown. The
volume is deferred, never discarded.

To see the case a per-process gate cannot handle, start a second instance:

```bash
docker compose --profile fleet up -d
```

Both pods report the same defect independently — `NEW` from one, `DUP` from the other — and the
receiver collapses them into one claim across two pods. That is the join no amount of in-process
work can do.

## Logger integrations

A large share of production errors are neither thrown past a route handler nor fatal — they are
caught and logged. `logger.error(err)` in a `catch` block is invisible to every other capture path
in this package, so pino and winston get their own.

```ts
import pino from 'pino';
import { pinoLogMethod, winstonErrorListener } from 'crash-heal-nodesdk';

const logger = pino({ hooks: { logMethod: pinoLogMethod() } });   // child loggers inherit it

winstonLogger.on('data', winstonErrorListener());                  // winston 3
```

Both capture at **error and above** by default — `error`, `fatal`, `crit`, `alert`, `emerg`, so
winston's npm and syslog scales and pino's numeric one are all covered. Adjust with
`pinoLogMethod({ minimumLevel: 40 })` or `winstonErrorListener({ levels: ['warn', 'error'] })`.

Each capture carries `log.level`, `log.logger` and `log.message`, so the fixer agent sees the
sentence the developer wrote next to the failure — "charging the customer failed" is intent that no
stack frame conveys.

**Only real `Error` objects are captured.** Both integrations look at the logged value, then at its
`err` / `error` / `exception` property, then (winston) at the splat arguments. A log line with no
error attached is a log line, not a defect, and is left alone.

That restriction has one sharp edge worth knowing. winston's `data` event fires *after* the logger's
format runs, and `format.errors({ stack: true })` replaces the `Error` with a plain object carrying
only `message` and a `stack` string — measured on winston 3.19, own keys exactly
`['level','message','stack']`. Under that format, `logger.error(err)` cannot be captured, and the
first occurrence prints a one-time warning. Both meta forms survive it:

```ts
logger.error('charging the customer failed', err);      // ✅ always works
logger.error('charging the customer failed', { err });  // ✅ always works
logger.error(err);                                      // ⚠️ lost under format.errors
```

Nothing is fabricated to paper over it. Frames come from V8 CallSites captured when the `Error` was
constructed, so building a substitute from the formatted stack string would attach frames pointing
into this package — sending a fixer agent to open `src/integrations/logger.ts` instead of the
defect. Reporting nothing is the honest failure; reporting the wrong file is not.

pino uses the `logMethod` hook rather than a destination stream because a stream receives serialised
JSON, by which point the `Error` is text and `err.cause` — what the fingerprint is built on — is gone.
The hook sits in front of the log call, so `method.apply` runs unconditionally: capture can never
suppress a log line.

One consequence of adding these: an error that reaches a route handler *and* gets logged is captured
twice. this library dedupes on the fingerprint, so this is one claim and one webhook with `occurrences`
counted twice — visible in `/quality`, harmless to the agent.

## Adding an integration

Integrations live in [`src/integrations/`](src/integrations/) and are deliberately mechanical —
read the framework's error hook, pull context from its request object, hand both to `captureError`.
Two rules hold for all of them:

**1. Observe, never intervene.** Prefer whichever hook does not own the outcome — Fastify's
`onError` rather than `setErrorHandler`, because the latter *replaces* the application's error
response. Where no such hook exists, forward onward exactly as received: the error to Express's
`next`, the arguments to pino's `method`, and outside the guarded block so a failure in capture
cannot suppress them. An error reporter that changes what the application does about an error is a
worse bug than the one it was installed to find.

**2. Build context with `httpContext()` or `logContext()`, never by hand.** The first strips the
query string, and that is a security control rather than tidiness — tokens live there and this
payload leaves the process. A control re-implemented in five files is one that will eventually be
missing from one of them.

**3. Never manufacture an `Error`.** Frames come from V8 CallSites captured at construction, so an
`Error` built inside an integration carries frames pointing at the integration. Where the real one
cannot be recovered — see the `format.errors` case in [`winston.ts`](src/integrations/winston.ts) —
capture nothing and say so once.

A complete integration is about thirty lines:

```ts
import { captureError } from '../index';
import { httpContext, safely } from './http';

export function myFrameworkHook() {
  return function crashHealHook(error: unknown, request: MyRequest): void {
    try {
      captureError(error, safely(() => httpContext({
        method: request.method,
        url: request.url,          // query stripped for you
        route: request.routePattern,
        headers: request.headers,
      })));
    } catch {
      // Reporting must never break the request.
    }
  };
}

interface MyRequest { method?: string; url?: string; routePattern?: string; headers?: Record<string, unknown>; }
```

Then export it from `src/integrations/index.ts` and add tests to `test/integrations.test.ts`.

Note the request type is a **structural interface, not an import of the framework**. That is what
keeps this package dependency-free and every integration safe to load regardless of what the
application actually uses.

## Relationship to OpenTelemetry

Measured on identical errors against `@opentelemetry/sdk-trace-node` and `span.recordException()`:

| | OTel | crash-heal-nodesdk |
|---|---|---|
| Exception type / message | ✅ (type uses `err.code`, so ENOENT) | ✅ |
| Stack positions source-mapped | ✅ *with `--enable-source-maps`* | ✅ |
| Frames | string, must be parsed | structured |
| **Cause chain** | ❌ absent entirely | ✅ walked |
| **Error properties** (`path`, `syscall`, `issues`, `constraint`) | ❌ 3 attributes only | ✅ flattened |
| **Source text at the throw site** | ❌ | ✅ code frames |
| Unhandled rejections | ❌ not by default | ✅ |
| `trace_id` correlation | ✅ | ❌ |
| HTTP route, `db.statement` | ✅ auto-instrumented | ❌ |
| k8s / container resource detection | ✅ | ❌ |
| Batching, retry, backpressure | ✅ mature | ❌ one POST per error |

Neither column is a superset. OTel is better at everything *around* the error; this is better at the
error itself. Running both is the intended configuration — keep OTel for traces and context, and let
this handle capture.

## Third-party libraries

Capture itself is universal — `type`, `code` and `properties` come off any Error object whatever
created it. **Stack quality is what varies**, and it depends on how the library produced the error.
Measured against real versions:

| Case | Result |
|---|---|
| Sync throw from library code (`pg-types` 2.2.0) | Full stack, app frame **and** `package: pg-types@2.2.0` |
| Validation error (`zod` 4.4.3) | App frame, plus `issues.0.path = user.email` and each message |
| **Async I/O error (`pg` 8.22.0 connect)** | **One frame, no app frame** |

That last row is not a defect in this library and no capture tool can fix it. The raw error is
literally one frame deep:

```
Error: connect ECONNREFUSED 127.0.0.1:59999
    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1637:16)
```

It is created in a libuv callback, and by then the JS stack that initiated the connection is gone.

**The fix is to wrap at the call site**, which is idiomatic anyway:

```ts
try {
  await client.connect();
} catch (cause) {
  throw new Error('loadPendingOrders: database unreachable', { cause });
}
```

The wrapper is constructed in your code, so it carries the app frame and the code frame; the cause
chain preserves the original with its `code` and `properties`. Verified — the outer link reports
`orders.ts:9` while the inner keeps `ECONNREFUSED` with `address`/`port`.

Worth noting how little this costs in practice: the errors that lose their stack this way are
overwhelmingly async I/O failures — connection resets, timeouts — which are infrastructure events
rather than code defects, and are exactly what a receiver should be filtering out before anything
opens a PR. The errors that *should* reach a fixer agent, thrown synchronously from application
code, are the ones that keep full stacks.

## Design notes

**Nothing here redacts, and that is currently a gap.** Reports go straight from the process to a
webhook, so a secret attached to an error leaves verbatim. `properties` is flattened to dotted keys
specifically to make redaction *tractable*: a redactor matches key names against
`pass|token|secret|auth|…`, and a nested object would hide `config.headers.authorization` from that
scan, whereas flattening puts every leaf where such a scan can see it. But the scan itself has to
happen at the receiver today.

**Error properties can carry credentials.** An axios error holds request headers; a driver's
connection error can hold a DSN with a password; a code frame can contain a hard-coded key three
lines above the throw site. Point this at a scratch endpoint and read an actual payload before you
point it at anything real.

**`Error.prepareStackTrace` is taken over cooperatively.** It is a single global slot that Sentry,
Datadog and `source-map-support` all want. This library stashes the CallSites and delegates
straight to whatever was already installed, leaving `err.stack` byte-identical. The remaining
hazard is one-directional — a library that installs *after* us and does not delegate will cut us
out — which is why `--require` matters.

**Crash semantics are untouched.** Capture uses `uncaughtExceptionMonitor`, not an
`uncaughtException` listener. An ordinary listener *suppresses* Node's default crash, making the
reporter responsible for reproducing it — and that reproduction is wrong wherever exiting is not
the default. Measured: inside a worker thread, an uncaught error is supposed to surface on the
parent's `error` event, and calling `process.exit` instead made the parent see nothing at all. The
monitor observes and returns, so Node's own handling is unchanged: same output, same exit code,
correct in workers. It reports unhandled rejections through the same callback, with `origin` naming
which occurred.

**Fatal errors are spooled to disk, synchronously.** The process dies immediately after the monitor
returns, and an async POST started there never arrives — measured, the receiver gets nothing. So a
crash report is written with `writeFileSync` before the process ends, and delivered on the next
start. Point `spoolDir` at a volume that outlives the container, or the crash that killed it is
lost on restart. Reports are deleted only after delivery succeeds.

**Delivery never throws.** Telemetry that can break the application it observes is worse than no
telemetry. Every failure path ends in a stderr line.

---

## Status

Capture, chain walking, source mapping, error properties, code frames, package attribution,
async-frame marking, fingerprinting, in-process deduplication, the crash spool and HTTP JSON
delivery are implemented and tested (`npm test`, 109 tests). Integrations: Express, Fastify, Koa,
pino, winston.

Verified end to end on Node 24 — a TypeScript app with an unhandled rejection delivers:

```
[Error] order-service failed to start          src/app.ts:15  sourceMapped=true
[Error] ENOENT: … open '/app/config/production.json'
        code       ENOENT
        properties {"errno":"-2","syscall":"open","path":"/app/config/production.json"}
        throw site src/app.ts:7  sourceMapped=true
             >  7 |   const raw = readFileSync('/app/config/production.json', 'utf8');
```

…and still exits 1. The code frame came from the source map, with no `.ts` file on disk.

Not done yet:

- **A crash that prevents startup is reported late, by design.** The spool is written synchronously
  so the report survives the process, and is drained on the next start — which for a *runtime* crash
  is the very next restart, seconds later, and is the case this is built for. An error that stops
  the service starting at all is different: it recurs every restart until a human intervenes, so the
  report lands after the fact. That is deliberate rather than unfixed. A service that will not boot
  is already maximally visible — a failed deploy, `CrashLoopBackOff`, the orchestrator shouting —
  and the usual cause is configuration, which is not something a code-fixing agent should be handed
  a PR for. Delivering before exit would need a synchronous send (`spawnSync`), since Node has no
  blocking HTTP; worth it only if boot failures turn out to be a real source of *code* defects here.
- **Request context covers request-scoped errors only.** The framework integrations attach
  `http.method`, `http.route` and `http.request_id` by reading the request in the error hook, which
  is why an Express handler's failure arrives with `http.route=/order/:id`. Anything thrown outside
  a handler — a timer, a queue consumer, a background job — carries none of it. `AsyncLocalStorage`
  survives `await` and would close that gap; the middleware form cannot.
- **No `trace_id` correlation.** If the service already runs OTel for traces, read the active span
  from `@opentelemetry/api` and attach it.
- **No batching.** One POST per error. Fine at current volume, and this library deduplicates on
  arrival, but a crash loop will be chatty.
- **`Promise.any` groups badly.** Its `AggregateError` carries no application frames of its own, and
  root-cause selection picks it over the suppressed members, so every `Promise.any` failure in a
  service collapses under `"All promises were rejected"` regardless of what actually broke. An
  over-merge, which is the direction where the second defect is never reported at all.
- **Cross-realm errors degrade to nothing.** Chain building tests `instanceof Error`, which is false
  for an error created in another realm — a `vm` context, and therefore Jest's module registry.
  Measured: such an error yields `type=ThrownValue`, no `code`, no frames, no properties, so it has
  no usable fingerprint and cannot be classified. `Error.isError` is the fix and is available on
  Node 20+.

Done since this list was first written, and no longer gaps: structured frames on the wire (no
formatted string for anyone to parse), and in-process fingerprinting and deduplication.

**Classification is not here.** Whether a failure is a code defect, a saturation event
(`ECONNREFUSED` under load, pool exhaustion) or a dependency outage decides whether it should reach
a code-fixing agent at all — routing a connection-pool timeout to something that opens PRs is the
expensive mistake. The SDK reports `code` and every own property on the error, which is what such a
rule table needs; the table itself belongs at the receiver, where it can be changed without
redeploying the fleet.
