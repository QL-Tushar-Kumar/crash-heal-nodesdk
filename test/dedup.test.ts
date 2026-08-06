import assert from 'node:assert/strict';
import test from 'node:test';

import { DedupStore } from '../src/dedup';
import { fingerprint, normalizeMessage } from '../src/fingerprint';
import { installStackTraceHook } from '../src/frames';
import { build, captureError, init, reset } from '../src/index';
import type { CapturedError, ExceptionInfo, Frame } from '../src/types';

installStackTraceHook(50);

function frame(overrides: Partial<Frame> = {}): Frame {
  return {
    declaringClass: null,
    method: 'handler',
    file: 'src/orders.js',
    line: 12,
    column: 3,
    applicationCode: true,
    native: false,
    sourceMapped: false,
    async: false,
    codeFrame: null,
    package: null,
    ...overrides,
  };
}

function link(overrides: Partial<ExceptionInfo> = {}): ExceptionInfo {
  return {
    type: 'TypeError',
    message: 'boom',
    code: null,
    properties: {},
    frames: [frame()],
    suppressed: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// normalizeMessage
// ---------------------------------------------------------------------------

test('collapses varying identifiers so one defect is one message', () => {
  assert.equal(normalizeMessage('Order 88213 not found'), 'Order <NUM> not found');
  assert.equal(normalizeMessage('Order 90114 not found'), 'Order <NUM> not found');
});

test('replaces uuids, ips, urls, emails and hex before the number rule sees them', () => {
  assert.equal(
    normalizeMessage('user 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed'),
    'user <UUID> failed',
  );
  assert.equal(normalizeMessage('connect ECONNREFUSED 10.0.11.4'), 'connect ECONNREFUSED <IP>');
  assert.equal(normalizeMessage('GET https://api.internal/v2/x?id=9 failed'), 'GET <URL> failed');
  assert.equal(normalizeMessage('no account for a.b+c@example.com'), 'no account for <EMAIL>');
  assert.equal(normalizeMessage('bad token deadbeefcafe1234'), 'bad token <HEX>');
});

test('leaves an empty or blank message as the empty string', () => {
  assert.equal(normalizeMessage(''), '');
  assert.equal(normalizeMessage('   '), '');
  assert.equal(normalizeMessage(null), '');
  assert.equal(normalizeMessage(undefined), '');
});

/**
 * Mirrors the Java `HELPFUL_NPE` carve-out exactly, including the fact that V8's own phrasing does
 * not match it. Asserted rather than left implicit: if someone later teaches this rule V8's
 * wording, the two implementations silently stop agreeing on the hash.
 */
test('keeps quoted identifiers in a JVM helpful-NPE message but not in V8 phrasing', () => {
  assert.equal(
    normalizeMessage('Cannot invoke "Order.getTenant()" because "order" is null'),
    'Cannot invoke "Order.getTenant()" because "order" is null',
  );
  assert.equal(
    normalizeMessage("Cannot read properties of undefined (reading 'total')"),
    'Cannot read properties of undefined (reading <STR>)',
  );
});

// ---------------------------------------------------------------------------
// fingerprint
// ---------------------------------------------------------------------------

test('the same defect with different business ids gives one hash', () => {
  const a = fingerprint([link({ message: 'Order 88213 not found' })]);
  const b = fingerprint([link({ message: 'Order 90114 not found' })]);

  assert.equal(a.hash, b.hash);
  assert.equal(a.hash.length, 16);
});

test('a different application line gives a different hash', () => {
  const a = fingerprint([link({ frames: [frame({ line: 12 })] })]);
  const b = fingerprint([link({ frames: [frame({ line: 40 })] })]);

  assert.notEqual(a.hash, b.hash);
});

test('a new wrapper around the same root cause keeps the hash', () => {
  const bare = fingerprint([link({ type: 'RangeError', message: 'index out of range' })]);
  const wrapped = fingerprint([
    link({ type: 'ServiceError', message: 'summary failed', frames: [frame({ line: 99 })] }),
    link({ type: 'RangeError', message: 'index out of range' }),
  ]);

  assert.equal(bare.hash, wrapped.hash);
});

test('a vendor line moving does not re-fingerprint the defect', () => {
  const vendor = (line: number) =>
    frame({ applicationCode: false, file: 'node_modules/express/lib/router.js', line });

  const before = fingerprint([link({ frames: [frame(), vendor(310)] })]);
  const after = fingerprint([link({ frames: [frame(), vendor(788)] })]);

  assert.equal(before.hash, after.hash);
});

test('nothing from the request or business context enters the hash', () => {
  // The guarantee the whole design rests on. An order id reaching the hash gives every order its
  // own claim and the receiver gets a webhook per order.
  const key = fingerprint([link({ message: 'Order 88213 not found', properties: { orderId: '88213' } })]);

  for (const input of [key.rootCauseType, key.normalizedMessage, ...key.topFrames]) {
    assert.ok(!input.includes('88213'), `business value leaked into the hash input: ${input}`);
  }
});

test('async-linked frames are excluded, so call style does not split a defect', () => {
  // `return await f()` gives V8 caller frames to link; a bare `return f()` does not.
  const awaited = fingerprint([
    link({ frames: [frame(), frame({ file: 'src/routes.js', line: 19, async: true })] }),
  ]);
  const bare = fingerprint([link({ frames: [frame()] })]);

  assert.equal(awaited.hash, bare.hash);
});

test('an all-async frame list still hashes rather than falling through to unknown', () => {
  const key = fingerprint([link({ frames: [frame({ async: true })] })]);

  assert.equal(key.topFrames.length, 1);
  assert.equal(key.rootCauseType, 'TypeError');
});

test('suppressed links are never chosen as the root cause', () => {
  const key = fingerprint([
    link({ type: 'AggregateError', message: 'all failed' }),
    link({ type: 'SideChannel', message: 'ignore me', suppressed: true }),
  ]);

  assert.equal(key.rootCauseType, 'AggregateError');
});

test('an empty chain hashes to a stable unknown rather than throwing', () => {
  const key = fingerprint([]);

  assert.equal(key.rootCauseType, 'unknown');
  assert.ok(key.stackTraceOmitted);
  assert.equal(key.hash, fingerprint([]).hash);
});

test('with no application frames it groups on vendor frames and says so', () => {
  const key = fingerprint([
    link({ frames: [frame({ applicationCode: false, file: 'node_modules/pg/lib/client.js' })] }),
  ]);

  assert.ok(key.noApplicationFrames);
  assert.equal(key.topFrames.length, 1);
});

test('two files holding a same-named function on the same line do not collide', () => {
  const a = fingerprint([link({ frames: [frame({ file: 'src/orders.js', method: 'load' })] })]);
  const b = fingerprint([link({ frames: [frame({ file: 'src/users.js', method: 'load' })] })]);

  assert.notEqual(a.hash, b.hash);
});

/**
 * Pins the wire format of the hash itself. The Java implementation must produce this same string
 * for this same input; a change here without a matching change there splits one defect into two
 * claims across a mixed fleet.
 */
test('the hash is the first 8 bytes of sha256 over the pipe-joined inputs', () => {
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  const key = fingerprint([link({ message: 'Order 88213 not found' })]);
  const expected = createHash('sha256')
    .update(['TypeError', 'Order <NUM> not found', 'src/orders.js#handler:12'].join('|'), 'utf8')
    .digest('hex')
    .slice(0, 16);

  assert.equal(key.hash, expected);
});

test('an absent line signs as -1, matching what the Java implementation maps null to at ingest', () => {
  const key = fingerprint([link({ frames: [frame({ line: null })] })]);

  assert.equal(key.topFrames[0], 'src/orders.js#handler:-1');
});

// ---------------------------------------------------------------------------
// DedupStore
// ---------------------------------------------------------------------------

test('the first sighting reports and the rest inside the cooldown do not', () => {
  const store = new DedupStore({ cooldownMs: 60_000 });

  assert.equal(store.record('abc', 0).report, true);
  for (let i = 1; i < 500; i++) {
    assert.equal(store.record('abc', i).report, false);
  }
  assert.equal(store.size(), 1);
});

test('counts every occurrence, including the ones it drops', () => {
  const store = new DedupStore({ cooldownMs: 60_000 });

  store.record('abc', 0);
  for (let i = 1; i < 12; i++) {
    store.record('abc', i);
  }
  const last = store.record('abc', 12);

  assert.equal(last.occurrences, 13);
  assert.equal(last.suppressed, 12);
});

test('re-reports once the cooldown elapses, carrying the backlog', () => {
  const store = new DedupStore({ cooldownMs: 1000 });

  assert.equal(store.record('abc', 0).report, true);
  store.record('abc', 100);
  store.record('abc', 200);

  const after = store.record('abc', 1000);
  assert.equal(after.report, true);
  // The two dropped between the two reports, so the receiver learns the real volume. The
  // occurrence at t=1000 is itself reported, so it is not among them.
  assert.equal(after.suppressed, 2);
  assert.equal(after.occurrences, 4);

  // The backlog resets, rather than being counted twice on the next window.
  store.record('abc', 1001);
  assert.equal(store.record('abc', 2000).suppressed, 1);
});

test('different fingerprints are independent', () => {
  const store = new DedupStore({ cooldownMs: 60_000 });

  assert.equal(store.record('abc', 0).report, true);
  assert.equal(store.record('def', 0).report, true);
  assert.equal(store.record('abc', 1).report, false);
  assert.equal(store.size(), 2);
});

test('firstSeen holds while lastSeen advances', () => {
  const store = new DedupStore({ cooldownMs: 60_000 });

  const first = store.record('abc', 0);
  const later = store.record('abc', 5000);

  assert.equal(later.firstSeen, first.firstSeen);
  assert.equal(later.lastSeen, new Date(5000).toISOString());
});

/**
 * A normaliser that misses a varying token turns every occurrence into a new fingerprint. Without a
 * bound, this map would then be a memory leak inside the library meant to be watching for them.
 */
test('evicts the least recently seen once the bound is reached', () => {
  const store = new DedupStore({ cooldownMs: 60_000, maxEntries: 3 });

  store.record('a', 0);
  store.record('b', 1);
  store.record('c', 2);
  store.record('a', 3); // touch 'a', so 'b' becomes the oldest
  store.record('d', 4);

  assert.equal(store.size(), 3);
  // 'b' was evicted, so it looks novel again; 'a' survived and is still suppressed.
  assert.equal(store.record('b', 5).report, true);
  assert.equal(store.record('a', 6).report, false);
});

test('a maxEntries of zero is clamped rather than dropping everything', () => {
  const store = new DedupStore({ maxEntries: 0 });

  assert.equal(store.record('a', 0).report, true);
  assert.equal(store.size(), 1);
});

// ---------------------------------------------------------------------------
// The gate, in the delivery path
// ---------------------------------------------------------------------------

function capturesFrom(run: () => void, options: Parameters<typeof init>[0] = {}): CapturedError[] {
  const captured: CapturedError[] = [];
  reset();
  init({ ...options, captureUnhandled: false, onCapture: (error) => captured.push(error) });
  run();
  reset();
  return captured;
}

function failAt(id: string): Error {
  return new Error(`Order ${id} not found`);
}

test('twelve occurrences of one defect deliver once', async () => {
  const captured: CapturedError[] = [];
  reset();
  init({ captureUnhandled: false, onCapture: (error) => captured.push(error) });

  for (const id of ['9001', '9002', '9003', '9004', '9005', '9006', '9007', '9008', '9009', '9010', '9011', '9012']) {
    await captureError(failAt(id));
  }
  reset();

  assert.equal(captured.length, 1, 'expected one delivery for twelve occurrences');
  assert.equal(captured[0].dedup?.occurrences, 1, 'the delivered one is the first sighting');
});

test('two genuinely different defects both deliver', async () => {
  const captured: CapturedError[] = [];
  reset();
  init({ captureUnhandled: false, onCapture: (error) => captured.push(error) });

  await captureError(new Error('Order 9001 not found'));
  await captureError(new TypeError('Cannot read properties of undefined'));
  reset();

  assert.equal(captured.length, 2);
  assert.notEqual(captured[0].fingerprint, captured[1].fingerprint);
});

test('the delivered payload carries the key and the inputs that produced it', async () => {
  const captured: CapturedError[] = [];
  reset();
  init({ captureUnhandled: false, onCapture: (error) => captured.push(error) });
  await captureError(failAt('9001'));
  reset();

  const payload = captured[0];
  assert.equal(typeof payload.fingerprint, 'string');
  assert.equal(payload.fingerprint!.length, 16);
  assert.ok(payload.fingerprintInputs!.includes('Order <NUM> not found'));
  assert.equal(payload.fingerprintInputs![0], 'Error');
  assert.ok(payload.dedup!.firstSeen);
});

test('dedup: false reports every occurrence and stamps no key', async () => {
  const captured: CapturedError[] = [];
  reset();
  init({ captureUnhandled: false, dedup: false, onCapture: (error) => captured.push(error) });

  await captureError(failAt('9001'));
  await captureError(failAt('9002'));
  reset();

  assert.equal(captured.length, 2);
  assert.equal(captured[0].fingerprint, undefined);
});

test('the gate never sees an error it was not asked to capture', () => {
  const captured = capturesFrom(() => {});
  assert.equal(captured.length, 0);
});

test('build() does not consume a dedup slot', async () => {
  const captured: CapturedError[] = [];
  reset();
  init({ captureUnhandled: false, onCapture: (error) => captured.push(error) });

  // Building a payload is not reporting one; it must not make the real report look like a repeat.
  build(failAt('9001'), 'handled', {});
  await captureError(failAt('9002'));
  reset();

  assert.equal(captured.length, 1);
  assert.equal(captured[0].dedup?.occurrences, 1);
});
