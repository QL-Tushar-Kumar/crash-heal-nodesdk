import assert from 'node:assert/strict';
import test from 'node:test';

import { framesFor, installStackTraceHook } from '../src/index';

installStackTraceHook(50);

const options = { applicationRoots: [process.cwd()] };

async function failing(id: number): Promise<never> {
  await null;
  throw new Error(`boom ${id}`);
}

// The two ways to call a promise-returning function from an async one. Both are ordinary code,
// and V8 treats them very differently: only the `await` form gives it a point to link the caller
// frames onto.
async function bareRepo(id: number) {
  return failing(id);
}
async function bareRoute(id: number) {
  return bareRepo(id);
}

async function awaitedRepo(id: number) {
  return await failing(id);
}
async function awaitedRoute(id: number) {
  return await awaitedRepo(id);
}

async function caught(fn: (id: number) => Promise<unknown>): Promise<Error> {
  try {
    await fn(1);
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to reject');
}

/**
 * The flag has to come from the runtime rather than from a heuristic over function names or file
 * paths, because it is the only thing that distinguishes a frame V8 reconstructed from one it
 * actually walked.
 */
test('marks frames the runtime recovered across an await', async () => {
  const frames = framesFor(await caught(awaitedRoute), options).filter((f) => f.applicationCode);

  const throwSite = frames[0];
  assert.equal(throwSite.method, 'failing');
  assert.equal(throwSite.async, false, 'the throw site is on the live stack, not linked');

  const linked = frames.filter((f) => f.async);
  assert.ok(linked.length > 0, 'expected the awaited callers to be marked');
  assert.ok(
    linked.some((f) => f.method === 'awaitedRepo'),
    'the calling frame is one V8 recovered by linking',
  );
});

/** A bare `return f()` has no await point, so there is nothing for V8 to link and none appear. */
test('reports no linked frames when the caller never awaited', async () => {
  const frames = framesFor(await caught(bareRoute), options).filter((f) => f.applicationCode);

  assert.ok(
    frames.every((f) => !f.async),
    'a chain with no await cannot produce asynchronously linked frames',
  );
});

/**
 * The property the fingerprint depends on, and the reason the flag exists at all.
 *
 * One defect reached through the two call styles yields different frame lists — that is V8, and it
 * is not something this library can prevent. What it can do is make the *hashed* subset identical, so
 * the two styles cannot produce two claims for one bug. Asserted on the frames themselves rather
 * than through the server so a regression here fails in this repo, where the flag is produced.
 */
test('the synchronous frames are identical across both call styles', async () => {
  const signature = (error: Error) =>
    framesFor(error, options)
      .filter((f) => f.applicationCode && !f.async)
      .map((f) => `${f.file}#${f.method}:${f.line}`);

  const bare = signature(await caught(bareRoute));
  const awaited = signature(await caught(awaitedRoute));

  assert.deepEqual(bare, awaited);
  assert.ok(bare.length > 0, 'excluding linked frames must not leave nothing to group on');
});

/** Whereas including them does not agree — the exact defect this guards against. */
test('including linked frames would split one defect in two', async () => {
  const all = (error: Error) =>
    framesFor(error, options)
      .filter((f) => f.applicationCode)
      .map((f) => `${f.file}#${f.method}:${f.line}`);

  assert.notDeepEqual(all(await caught(bareRoute)), all(await caught(awaitedRoute)));
});

/** Repeated invocations of one defect must not drift, or grouping is unstable on its own. */
test('the same defect reports the same frames on every invocation', async () => {
  const signature = async () =>
    framesFor(await caught(awaitedRoute), options)
      .filter((f) => f.applicationCode && !f.async)
      .map((f) => `${f.file}#${f.method}:${f.line}`)
      .join('|');

  assert.equal(await signature(), await signature());
  assert.equal(await signature(), await signature());
});
