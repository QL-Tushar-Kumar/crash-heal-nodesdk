import assert from 'node:assert/strict';
import test from 'node:test';

import { expressErrorHandler, init, installStackTraceHook, reset } from '../src/index';

installStackTraceHook(50);

/**
 * Express identifies error middleware by arity — exactly four declared parameters. With three it
 * silently registers as ordinary middleware and never runs, which would look like "capture is
 * broken" with nothing in any log to explain it.
 */
test('declares four parameters so Express registers it as error middleware', () => {
  assert.equal(expressErrorHandler().length, 4);
});

test('passes the error onward so the application still renders its own response', () => {
  const captured: unknown[] = [];
  const handler = expressErrorHandler();
  const error = new Error('boom');

  handler(error, { method: 'GET', url: '/x' } as never, {}, (forwarded) => captured.push(forwarded));

  assert.deepEqual(captured, [error], 'swallowing the error would change what the client sees');
});

test('captures the route pattern rather than the concrete path', () => {
  const seen: Record<string, unknown>[] = [];
  init({ serviceName: 'test', captureUnhandled: false, onCapture: (e) => seen.push(e.context) });

  expressErrorHandler()(
    new Error('boom'),
    {
      method: 'POST',
      originalUrl: '/orders/88213?token=secret-value',
      route: { path: '/orders/:id' },
      baseUrl: '',
      headers: { 'x-request-id': 'req-42' },
    } as never,
    {},
    () => {},
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0]['http.route'], '/orders/:id', 'the pattern is what stays stable across requests');
  assert.equal(seen[0]['http.method'], 'POST');
  assert.equal(seen[0]['http.request_id'], 'req-42');
  reset();
});

/** This payload leaves the process, and query strings routinely carry tokens and API keys. */
test('drops the query string', () => {
  const seen: Record<string, unknown>[] = [];
  init({ serviceName: 'test', captureUnhandled: false, onCapture: (e) => seen.push(e.context) });

  expressErrorHandler()(
    new Error('boom'),
    { method: 'GET', originalUrl: '/search?apiKey=sk-live-1234&q=x' } as never,
    {},
    () => {},
  );

  const path = String(seen[0]['http.path']);
  assert.equal(path, '/search');
  assert.ok(!path.includes('apiKey'), 'a token in the query string must not reach the payload');
  reset();
});

test('survives a request object it does not understand', () => {
  const handler = expressErrorHandler();
  let forwarded = false;
  assert.doesNotThrow(() => handler(new Error('x'), null as never, {}, () => { forwarded = true; }));
  assert.equal(forwarded, true, 'the error must still propagate even when context extraction fails');
});
