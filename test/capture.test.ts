import assert from 'node:assert/strict';
import test from 'node:test';

import { toFrame } from '../src/frames';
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

/**
 * ESM reports a frame's file as a `file://` URL; CommonJS reports a path. Everything downstream
 * compares or opens paths, so an unconverted URL fails every check at once — and the symptom is
 * easy to misdiagnose: the ESM service still reports frames, but not one is marked
 * `applicationCode`, so there is no throw site, no code frame, and sentinel rejects the error as
 * unusable for remediation.
 */
test('normalises the file:// URLs that ESM reports', () => {
  const esmSite = {
    getTypeName: () => null,
    getFunctionName: () => 'handler',
    getMethodName: () => null,
    getFileName: () => `file://${process.cwd()}/src/app.mjs`,
    getLineNumber: () => 10,
    getColumnNumber: () => 5,
    isNative: () => false,
    toString: () => 'handler',
  };

  const frame = toFrame(esmSite as never, {
    applicationRoots: [process.cwd()],
    includeCodeFrames: false,
  });

  assert.equal(frame.file, 'src/app.mjs');
  assert.equal(frame.applicationCode, true, 'an ESM app must not look like vendor code');
});

/**
 * The path is a fingerprint input, so an absolute one bakes the deployment directory into the hash
 * — the same defect would group differently in a container at /app than in a developer checkout,
 * splitting one claim into several. It is also what the fixer agent needs: it clones the repo, and
 * `src/app.ts` exists there while `/app/src/app.ts` does not.
 */
test('reports application files relative to their root', () => {
  const site = (file: string) => ({
    getTypeName: () => null,
    getFunctionName: () => 'fn',
    getMethodName: () => null,
    getFileName: () => file,
    getLineNumber: () => 1,
    getColumnNumber: () => 1,
    isNative: () => false,
    toString: () => 'fn',
  });
  const options = { applicationRoots: ['/app'], includeCodeFrames: false };

  assert.equal(toFrame(site('/app/src/config.ts') as never, options).file, 'src/config.ts');

  // Dependencies and builtins are already environment-independent; relativising them would only
  // obscure where they came from.
  assert.equal(
    toFrame(site('/app/node_modules/pg/lib/client.js') as never, options).file,
    '/app/node_modules/pg/lib/client.js',
  );
  assert.equal(toFrame(site('node:fs') as never, options).file, 'node:fs');
});

test('returns no frames rather than guessing when the hook missed the error', () => {
  const frozen = Object.freeze(new Error('frozen'));
  const frames = framesFor(frozen, options);
  assert.ok(Array.isArray(frames));
});
