import assert from 'node:assert/strict';
import test from 'node:test';

import { buildChain, installStackTraceHook, rootCause } from '../src/index';

installStackTraceHook(50);

const options = { applicationRoots: [process.cwd()] };

/**
 * The capability that has no string-parsing equivalent.
 *
 * `err.stack` contains only the error it belongs to — `err.cause` never appears in it. Anything
 * reading `exception.stacktrace` off an OTLP record therefore cannot see the chain, and the fingerprint
 * fingerprints on the *root cause*, so getting this wrong regroups every wrapped error.
 */
test('walks err.cause to the true root cause', () => {
  const root = new Error('connection refused');
  const middle = new Error('could not load order', { cause: root });
  const outer = new Error('request failed', { cause: middle });

  const chain = buildChain(outer, options);

  assert.equal(chain.length, 3);
  assert.equal(chain[0].message, 'request failed');
  assert.equal(rootCause(chain)?.message, 'connection refused');
});

test('captures err.code as a first-class classifier key', () => {
  const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const chain = buildChain(error, options);
  assert.equal(chain[0].code, 'ECONNREFUSED');
});

/**
 * Node's own codes are strings, but plenty of clients number theirs — Twilio raises `code: 21211`
 * for an invalid phone number, and MongoDB numbers its server errors. Accepting only strings
 * silently dropped the most identifying field on those errors. Measured against twilio 6.0.2.
 */
test('accepts a numeric error code, as HTTP API clients raise', () => {
  const twilioShaped = Object.assign(new Error("The 'To' number is not a valid phone number."), {
    code: 21211,
    moreInfo: 'https://www.twilio.com/docs/errors/21211',
  });

  const chain = buildChain(twilioShaped, options);
  assert.equal(chain[0].code, '21211', 'a numeric code must survive as its string form');
  assert.equal(chain[0].properties.moreInfo, 'https://www.twilio.com/docs/errors/21211');
});

test('ignores a code that is neither string nor finite number', () => {
  for (const code of [undefined, null, {}, NaN, () => {}]) {
    assert.equal(buildChain(Object.assign(new Error('x'), { code }), options)[0].code, null);
  }
});

/**
 * AggregateError members are parallel failures, not a deeper cause. Marking them suppressed keeps
 * them out of root-cause selection — the same defect the JVM path hit when Reactor's
 * OnAssemblyException hijacked the fingerprint.
 */
test('marks AggregateError members suppressed so they cannot become the root cause', () => {
  const real = new Error('the actual cause');
  const aggregate = new AggregateError([new Error('sibling a'), new Error('sibling b')], 'all failed');
  (aggregate as Error & { cause?: unknown }).cause = real;

  const chain = buildChain(aggregate, options);
  const suppressed = chain.filter((link) => link.suppressed);

  assert.equal(suppressed.length, 2);
  assert.ok(suppressed.every((link) => link.message.startsWith('sibling')));
  assert.equal(rootCause(chain)?.message, 'the actual cause');
});

test('terminates on a cyclic cause graph', () => {
  const a = new Error('a') as Error & { cause?: unknown };
  const b = new Error('b') as Error & { cause?: unknown };
  a.cause = b;
  b.cause = a;

  const chain = buildChain(a, options);
  assert.ok(chain.length <= 10, `expected the depth guard to stop the walk, got ${chain.length}`);
});

test('normalises non-Error throws', () => {
  assert.equal(buildChain('just a string', options)[0].type, 'ThrownString');
  assert.equal(buildChain(null, options)[0].type, 'ThrownNullish');
  assert.equal(buildChain({ odd: true }, options)[0].type, 'ThrownValue');
});

test('attaches frames to every link in the chain, not just the outermost', () => {
  const root = new Error('deep');
  const outer = new Error('shallow', { cause: root });

  const chain = buildChain(outer, options);
  assert.ok(chain[0].frames.length > 0);
  assert.ok(chain[1].frames.length > 0, 'the root cause needs its own frames — it is the throw site');
});
