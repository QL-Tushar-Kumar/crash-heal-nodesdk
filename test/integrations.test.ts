import assert from 'node:assert/strict';
import test from 'node:test';

import {
  expressErrorHandler,
  fastifyOnError,
  httpContext,
  init,
  installStackTraceHook,
  koaErrorListener,
  pinoLogMethod,
  reset,
  resetLoggerWarning,
  rootCauseOf,
  winstonErrorListener,
  type CapturedError,
} from '../src/index';

installStackTraceHook(50);

/** Runs `trigger` with capture wired, and returns everything it captured. */
function capturesFrom(trigger: () => void): CapturedError[] {
  const seen: CapturedError[] = [];
  init({ serviceName: 'test', captureUnhandled: false, onCapture: (e) => seen.push(e) });
  trigger();
  reset();
  return seen;
}

/** Runs `trigger` with capture wired, and returns the context of the single captured error. */
function contextFrom(trigger: () => void): Record<string, unknown> {
  const seen = capturesFrom(trigger);
  assert.equal(seen.length, 1, 'expected exactly one capture');
  return seen[0].context;
}

/** Collects anything written to stderr while `run` executes. */
function stderrFrom(run: () => void): string {
  const original = process.stderr.write.bind(process.stderr);
  let captured = '';
  process.stderr.write = ((chunk: string) => {
    captured += chunk;
    return true;
  }) as typeof process.stderr.write;
  try {
    run();
  } finally {
    process.stderr.write = original;
  }
  return captured;
}

// ---------------------------------------------------------------- shared context rules

/**
 * The query string is dropped centrally rather than per integration. Tokens live there and this
 * payload leaves the process, so a control re-implemented in five files is one that will eventually
 * be missing from one of them.
 */
test('httpContext strips the query string', () => {
  const context = httpContext({ method: 'GET', url: '/search?apiKey=sk-live-1234&q=x' });
  assert.equal(context['http.path'], '/search');
  assert.ok(!JSON.stringify(context).includes('sk-live'), 'no part of the query may survive');
});

test('httpContext falls back to the concrete path when no route pattern exists', () => {
  assert.equal(httpContext({ url: '/orders/88213' })['http.route'], '/orders/88213');
});

test('httpContext omits what it cannot determine rather than emitting undefined', () => {
  assert.deepEqual(httpContext({}), {});
});

test('httpContext reads a request id from the usual headers', () => {
  assert.equal(httpContext({ headers: { 'x-request-id': 'req-42' } })['http.request_id'], 'req-42');
  assert.equal(
    httpContext({ headers: { 'x-correlation-id': 'corr-7' } })['http.request_id'],
    'corr-7',
  );
});

// ---------------------------------------------------------------- express

/**
 * Express identifies error middleware by arity — exactly four declared parameters. With three it
 * silently registers as ordinary middleware and never runs, which presents as "capture is broken"
 * with nothing in any log to explain it.
 */
test('express: declares four parameters so Express registers it as error middleware', () => {
  assert.equal(expressErrorHandler().length, 4);
});

test('express: passes the error onward so the application still renders its own response', () => {
  const forwarded: unknown[] = [];
  const error = new Error('boom');
  expressErrorHandler()(error, { method: 'GET', url: '/x' } as never, {}, (e) => forwarded.push(e));
  assert.deepEqual(forwarded, [error], 'swallowing it would change what the client sees');
});

test('express: reports the route pattern, including a router mount prefix', () => {
  const context = contextFrom(() =>
    expressErrorHandler()(
      new Error('boom'),
      {
        method: 'POST',
        originalUrl: '/api/orders/88213?token=secret',
        route: { path: '/orders/:id' },
        baseUrl: '/api',
        headers: { 'x-request-id': 'req-42' },
      } as never,
      {},
      () => {},
    ),
  );

  assert.equal(context['http.route'], '/api/orders/:id');
  assert.equal(context['http.path'], '/api/orders/88213');
  assert.equal(context['http.method'], 'POST');
  assert.equal(context['http.request_id'], 'req-42');
});

test('express: survives a request object it does not understand', () => {
  let forwarded = false;
  assert.doesNotThrow(() =>
    expressErrorHandler()(new Error('x'), null as never, {}, () => { forwarded = true; }),
  );
  assert.equal(forwarded, true, 'the error must propagate even when context extraction fails');
});

// ---------------------------------------------------------------- fastify

/** `onError` observes; `setErrorHandler` would replace the application's own error response. */
test('fastify: calls done() so the hook chain continues', () => {
  let done = false;
  fastifyOnError()({ method: 'GET', url: '/x' } as never, {}, new Error('boom'), () => { done = true; });
  assert.equal(done, true);
});

test('fastify: reads the route pattern from routeOptions', () => {
  const context = contextFrom(() =>
    fastifyOnError()(
      { method: 'GET', url: '/orders/9?x=1', routeOptions: { url: '/orders/:id' } } as never,
      {},
      new Error('boom'),
      () => {},
    ),
  );
  assert.equal(context['http.route'], '/orders/:id');
  assert.equal(context['http.path'], '/orders/9');
});

/** The property moved in Fastify 4.10; reading only the new name would silently degrade older apps. */
test('fastify: falls back to routerPath on Fastify 4', () => {
  const context = contextFrom(() =>
    fastifyOnError()(
      { method: 'GET', url: '/legacy/3', routerPath: '/legacy/:id' } as never,
      {},
      new Error('boom'),
      () => {},
    ),
  );
  assert.equal(context['http.route'], '/legacy/:id');
});

// ---------------------------------------------------------------- koa

test('koa: reads the matched route from koa-router', () => {
  const context = contextFrom(() =>
    koaErrorListener()(new Error('boom'), {
      method: 'DELETE',
      originalUrl: '/users/12?admin=1',
      _matchedRoute: '/users/:id',
      headers: { 'x-request-id': 'k-1' },
    } as never),
  );
  assert.equal(context['http.route'], '/users/:id');
  assert.equal(context['http.path'], '/users/12');
  assert.equal(context['http.method'], 'DELETE');
});

test('koa: works without a router, falling back to the path', () => {
  const context = contextFrom(() =>
    koaErrorListener()(new Error('boom'), { method: 'GET', url: '/plain' } as never),
  );
  assert.equal(context['http.route'], '/plain');
});

test('koa: survives a context it does not understand', () => {
  assert.doesNotThrow(() => koaErrorListener()(new Error('x'), null as never));
});

// ---------------------------------------------------------------- winston

/**
 * The record shapes below were measured against winston 3.19: `logger.on('data')` fires after the
 * logger format runs, and each idiom leaves the Error in a different place. Reproduced structurally
 * here rather than by depending on winston, matching how the framework integrations are tested.
 */
const SPLAT = Symbol.for('splat');

test('winston: captures a bare Error, which arrives as the record itself', () => {
  // Without format.errors, `logger.error(new Error('x'))` delivers an info that IS the Error.
  const error = Object.assign(new Error('bare boom'), { level: 'error' });
  const captured = capturesFrom(() => winstonErrorListener()(error as never));

  assert.equal(captured.length, 1);
  assert.equal(rootCauseOf(captured[0])?.message, 'bare boom');
  assert.equal(captured[0].context['log.logger'], 'winston');
  assert.equal(captured[0].context['log.level'], 'error');
});

test('winston: finds the error in splat, from logger.error("msg", err)', () => {
  const error = new Error('splat boom');
  const context = contextFrom(() =>
    winstonErrorListener()({
      level: 'error',
      message: 'charging the customer failed',
      [SPLAT]: [error],
    } as never),
  );

  assert.equal(context['log.message'], 'charging the customer failed');
  assert.equal(context['log.level'], 'error');
});

test('winston: finds the error in a meta property, from logger.error("msg", { err })', () => {
  const captured = capturesFrom(() =>
    winstonErrorListener()({ level: 'error', message: 'failed', err: new Error('nested boom') } as never),
  );

  assert.equal(captured.length, 1);
  assert.equal(rootCauseOf(captured[0])?.message, 'nested boom');
});

/** Frames must describe the defect, so the Error the caller built is the one that gets reported. */
test('winston: reports the logged error itself, not one manufactured here', () => {
  const error = new Error('the real one');
  const captured = capturesFrom(() =>
    winstonErrorListener()({ level: 'error', message: 'wrapped', err: error } as never),
  );

  const frames = captured[0].chain[0].frames;
  assert.ok(frames.length > 0, 'the logged error keeps its own frames');
  assert.ok(
    !frames.some((f) => String(f.file).includes('integrations/logger')),
    'no frame may point at the capture path itself',
  );
});

test('winston: ignores levels below error', () => {
  const captured = capturesFrom(() => {
    const listen = winstonErrorListener();
    listen({ level: 'warn', message: 'a warning', err: new Error('ignored') } as never);
    listen({ level: 'info', message: 'an info', err: new Error('ignored') } as never);
  });
  assert.equal(captured.length, 0, 'a warning is not a defect');
});

test('winston: honours a custom level set', () => {
  const captured = capturesFrom(() =>
    winstonErrorListener({ levels: ['warn'] })({
      level: 'warn',
      message: 'escalated',
      err: new Error('boom'),
    } as never),
  );
  assert.equal(captured.length, 1);
});

/**
 * `format.errors({ stack: true })` replaces the Error with `{ level, message, stack }` — measured on
 * winston 3.19, own keys exactly those three, error object gone. Fabricating one from the string
 * would attach frames pointing at this library's own code, so this reports nothing and says why once.
 */
test('winston: does not invent an error when format.errors has already stripped it', () => {
  resetLoggerWarning();
  let captured: CapturedError[] = [];

  const written = stderrFrom(() => {
    captured = capturesFrom(() => {
      const listen = winstonErrorListener();
      const stripped = { level: 'error', message: 'boom', stack: 'Error: boom\n    at x (/app/a.js:1:1)' };
      listen(stripped as never);
      listen(stripped as never);
    });
  });

  assert.equal(captured.length, 0, 'a fabricated stack would send the agent to the wrong file');
  assert.equal(written.match(/\[crash-heal\] winston:/g)?.length, 1, 'warns once, not once per error');
  assert.match(written, /logger\.error\(err\)/, 'the warning must say what to do instead');
});

test('winston: says nothing about an ordinary message logged at error level', () => {
  resetLoggerWarning();
  const written = stderrFrom(() => {
    const captured = capturesFrom(() =>
      winstonErrorListener()({ level: 'error', message: 'could not reach the cache' } as never),
    );
    assert.equal(captured.length, 0);
  });
  assert.equal(written, '', 'no Error and no stack is a log line, not a misconfiguration');
});

test('winston: survives a record it does not understand', () => {
  const listen = winstonErrorListener();
  assert.doesNotThrow(() => listen(null as never));
  assert.doesNotThrow(() => listen('a string' as never));
  assert.doesNotThrow(() => listen({ level: 42 } as never));
});

// ---------------------------------------------------------------- pino

/** pino 10.3: the hook receives the raw arguments, so the Error is still an object at this point. */
test('pino: captures logger.error(err)', () => {
  const captured = capturesFrom(() =>
    pinoLogMethod().call({ levels: { labels: { 50: 'error' } } }, [new Error('pino boom')], () => {}, 50),
  );

  assert.equal(captured.length, 1);
  assert.equal(rootCauseOf(captured[0])?.message, 'pino boom');
  assert.equal(captured[0].context['log.level'], 'error');
  assert.equal(captured[0].context['log.logger'], 'pino');
});

test('pino: captures the canonical logger.error({ err }, "msg") idiom', () => {
  const captured = capturesFrom(() =>
    pinoLogMethod().call(
      { levels: { labels: { 50: 'error' } } },
      [{ err: new Error('nested boom'), orderId: 88213 }, 'charging the customer failed'],
      () => {},
      50,
    ),
  );

  assert.equal(rootCauseOf(captured[0])?.message, 'nested boom');
  assert.equal(captured[0].context['log.message'], 'charging the customer failed');
});

test('pino: ignores levels below error, and captures fatal', () => {
  const captured = capturesFrom(() => {
    const hook = pinoLogMethod();
    const self = { levels: { labels: { 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' } } };
    hook.call(self, [new Error('ignored')], () => {}, 40);
    hook.call(self, [new Error('kept')], () => {}, 60);
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].context['log.level'], 'fatal');
});

/**
 * The hook runs *in front of* the log call, so unlike every other integration it can suppress
 * output. `method.apply` therefore sits outside the guarded block: it must run whatever happens.
 */
test('pino: always writes the log line, even when capture is impossible', () => {
  const written: unknown[][] = [];
  const method = (...args: unknown[]) => written.push(args);

  // No init() at all — captureError takes its "called before init" path and writes to stderr.
  stderrFrom(() => {
    pinoLogMethod().call({} as never, [new Error('boom'), 'context'], method, 50);
    pinoLogMethod().call(null as never, ['just a string'], method, 50);
  });

  assert.equal(written.length, 2, 'logging must not depend on capture succeeding');
  assert.equal(written[1][0], 'just a string', 'arguments pass through untouched');
});

test('pino: names the level numerically when the logger has no label for it', () => {
  const context = contextFrom(() =>
    pinoLogMethod({ minimumLevel: 35 }).call({} as never, [new Error('boom')], () => {}, 35),
  );
  assert.equal(context['log.level'], '35');
});
