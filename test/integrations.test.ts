import assert from 'node:assert/strict';
import test from 'node:test';

import {
  expressErrorHandler,
  fastifyOnError,
  httpContext,
  init,
  installStackTraceHook,
  koaErrorListener,
  reset,
} from '../src/index';

installStackTraceHook(50);

/** Runs `trigger` with capture wired, and returns the context of the single captured error. */
function contextFrom(trigger: () => void): Record<string, unknown> {
  const seen: Record<string, unknown>[] = [];
  init({ serviceName: 'test', captureUnhandled: false, onCapture: (e) => seen.push(e.context) });
  trigger();
  reset();
  assert.equal(seen.length, 1, 'expected exactly one capture');
  return seen[0];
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
