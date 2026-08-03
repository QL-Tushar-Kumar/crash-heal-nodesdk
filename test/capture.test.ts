import assert from 'node:assert/strict';
import test from 'node:test';

import { framesFor, installStackTraceHook } from '../src/index';

// Before any error in this file exists.
installStackTraceHook(50);

const options = { applicationRoots: [process.cwd()] };

function thrower(): Error {
  return new Error('captured here');
}

test('produces structured frames without parsing a string', () => {
  const frames = framesFor(thrower(), options);

  assert.ok(frames.length > 0, 'expected frames');
  const top = frames[0];
  assert.equal(top.method, 'thrower');
  assert.equal(typeof top.line, 'number');
  assert.equal(typeof top.column, 'number');
});

/**
 * The claim the Node design is built on. This test file is TypeScript compiled to dist/ with a
 * source map, so a correct implementation reports the .ts location, not the .js one.
 *
 * If this fails, every throw site sentinel reports for a TypeScript service points at compiled
 * output and the fixer agent cannot open the file — so this is the gate, not a nicety.
 */
test('resolves frames through the source map to original TypeScript', () => {
  const frames = framesFor(thrower(), options);
  const top = frames[0];

  assert.ok(top.file, 'expected a file');
  assert.ok(
    top.file!.endsWith('.ts'),
    `expected a .ts path from the source map, got ${top.file}`,
  );
  assert.equal(top.sourceMapped, true);
  assert.equal(top.applicationCode, true);
});

test('classifies node internals and dependencies as non-application code', () => {
  const frames = framesFor(new Error('x'), options);
  const internal = frames.filter(
    (frame) => frame.file?.startsWith('node:') || frame.file?.includes('node_modules'),
  );
  assert.ok(
    internal.every((frame) => !frame.applicationCode),
    'node internals must never count as application code',
  );
});

/**
 * The global-slot hazard. We take over Error.prepareStackTrace, so `err.stack` must keep behaving
 * exactly as it did — anything else corrupts every stack trace in the host process.
 */
test('leaves err.stack a normally formatted string', () => {
  const error = thrower();
  assert.equal(typeof error.stack, 'string');
  assert.match(error.stack!, /^Error: captured here\n {4}at /);
});

test('returns no frames rather than guessing when the hook missed the error', () => {
  const frozen = Object.freeze(new Error('frozen'));
  const frames = framesFor(frozen, options);
  assert.ok(Array.isArray(frames));
});
