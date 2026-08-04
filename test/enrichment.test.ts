import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { buildChain, installStackTraceHook } from '../src/index';
import { extraProperties } from '../src/properties';
import { packageFor } from '../src/source';

installStackTraceHook(50);

const options = { applicationRoots: [process.cwd()] };

/**
 * The largest single gain over the JVM path. A Java exception carries nothing but type, message,
 * cause and stack; a real Node error carries the detail that makes the defect fixable.
 */
test('captures the system-error detail that makes ENOENT actionable', () => {
  let thrown: unknown;
  try {
    fs.readFileSync('/definitely/not/here/prod.json');
  } catch (error) {
    thrown = error;
  }

  const properties = extraProperties(thrown);
  assert.equal(properties.syscall, 'open');
  assert.equal(
    properties.path,
    '/definitely/not/here/prod.json',
    'the missing path is the whole point — without it the agent only knows "a file was absent"',
  );
});

test('flattens nested properties to dotted keys so key-based redaction can see them', () => {
  // Shaped like an axios error, whose config carries request headers.
  const error = Object.assign(new Error('Request failed with status code 500'), {
    config: { url: 'https://api.internal/orders', headers: { authorization: 'Bearer abc123' } },
    response: { status: 500 },
  });

  const properties = extraProperties(error);

  assert.equal(properties['config.url'], 'https://api.internal/orders');
  assert.equal(properties['response.status'], '500');
  assert.ok(
    'config.headers.authorization' in properties,
    'a nested secret must surface as a flat key, or sentinel\'s key-pattern redactor cannot match it',
  );
});

test('survives throwing getters and circular references', () => {
  const error = new Error('hostile') as Error & { self?: unknown };
  Object.defineProperty(error, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter exploded');
    },
  });
  error.self = error;

  const properties = extraProperties(error);
  assert.ok(!('boom' in properties));
  assert.equal(properties.self, '[circular]');
});

/**
 * A shared reference is not a cycle. Tracking every object ever visited — rather than the current
 * path — silently reported a real ZodError's `issues` as "[circular]", discarding the only field
 * that says what failed validation.
 */
test('does not mistake a shared reference for a cycle', () => {
  const shared = { detail: 'referenced twice' };
  const error = Object.assign(new Error('shared'), { first: shared, second: shared });

  const properties = extraProperties(error);
  assert.equal(properties['first.detail'], 'referenced twice');
  assert.equal(
    properties['second.detail'],
    'referenced twice',
    'the second branch must be walked too — it is shared, not cyclic',
  );
});

/** Zod reports the failing field as issues[n].path, one level deeper than the depth cap allows. */
test('collapses primitive arrays so a validation path stays readable', () => {
  const error = Object.assign(new Error('Validation failed'), {
    issues: [{ path: ['user', 'email'], code: 'invalid_format', message: 'Invalid email address' }],
  });

  const properties = extraProperties(error);
  assert.equal(properties['issues.0.path'], 'user.email');
  assert.equal(properties['issues.0.message'], 'Invalid email address');
});

/**
 * An absent property is not a value. Stringifying it wrote the literal text "undefined" into the
 * payload, indistinguishable from a field genuinely holding that string — twilio leaves `status`
 * and `details` unset on most errors, so this was noise on every one of them.
 */
test('skips undefined properties but keeps an explicit null', () => {
  const error = Object.assign(new Error('api failed'), {
    status: undefined,
    details: undefined,
    parent: null,
    moreInfo: 'https://example.com/errors/1',
  });

  const properties = extraProperties(error);

  assert.ok(!('status' in properties), 'an unset property must not appear at all');
  assert.ok(!('details' in properties));
  assert.equal(properties.parent, 'null', 'an explicit null is a value — something set it');
  assert.equal(properties.moreInfo, 'https://example.com/errors/1');
});

test('omits standard fields already modelled as first-class', () => {
  const properties = extraProperties(new Error('plain'));
  for (const key of ['name', 'message', 'stack', 'cause']) {
    assert.ok(!(key in properties), `${key} must not be duplicated into properties`);
  }
});

/**
 * The deployed build and repository HEAD routinely differ. When they do, the line number alone
 * points the agent at the wrong code with no way to notice, so the frame carries the source it
 * actually ran.
 */
test('attaches a code frame to application frames', () => {
  const chain = buildChain(new Error('needs context'), options);
  const frame = chain[0].frames.find((candidate) => candidate.applicationCode);

  assert.ok(frame, 'expected an application frame');
  assert.ok(frame!.codeFrame, 'expected a code frame');
  assert.equal(frame!.codeFrame!.target, frame!.line);
  assert.ok(frame!.codeFrame!.lines.length > 0);

  const targetLine = frame!.codeFrame!.lines[frame!.codeFrame!.target - frame!.codeFrame!.start];
  assert.match(targetLine, /needs context/, 'the code frame must actually show the failing line');
});

test('does not attach code frames to dependency internals', () => {
  const chain = buildChain(new Error('x'), options);
  const dependency = chain[0].frames.filter((frame) => !frame.applicationCode);
  assert.ok(dependency.every((frame) => frame.codeFrame === null));
});

test('respects includeCodeFrames: false', () => {
  const chain = buildChain(new Error('quiet'), { ...options, includeCodeFrames: false });
  assert.ok(chain[0].frames.every((frame) => frame.codeFrame === null));
});

/** Whether the throw site is yours or a dependency's changes the fix entirely. */
test('attributes dependency frames to a package', () => {
  assert.deepEqual(packageFor('/app/node_modules/pg/lib/client.js')?.name, 'pg');
  assert.deepEqual(packageFor('/app/node_modules/@scope/thing/index.js')?.name, '@scope/thing');
  assert.equal(
    packageFor('/app/node_modules/a/node_modules/b/index.js')?.name,
    'b',
    'nested installs: the last node_modules segment is the real owner',
  );
  assert.equal(packageFor('/app/src/orders.ts'), null);
});
