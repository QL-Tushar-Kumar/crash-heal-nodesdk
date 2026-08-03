import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { drain, spool } from '../src/spool';
import type { CapturedError } from '../src/types';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'sentinel-spool-test-'));
}

const sample: CapturedError = {
  chain: [{ type: 'Error', message: 'fatal', code: null, properties: {}, frames: [], suppressed: false }],
  mechanism: 'uncaughtException',
  timestamp: new Date().toISOString(),
  context: {},
};

/**
 * The reason the spool exists. An async POST started from uncaughtExceptionMonitor never arrives —
 * the process is torn down before the socket completes — so a fatal error only survives if it is
 * written synchronously.
 */
test('writes synchronously, so the report exists the instant spool() returns', () => {
  const dir = scratch();
  spool(dir, sample);
  assert.equal(readdirSync(dir).length, 1, 'no await, no callback — it must already be on disk');
});

test('drains, delivers and removes', async () => {
  const dir = scratch();
  spool(dir, sample);

  const delivered: CapturedError[] = [];
  const count = await drain(dir, async (error) => { delivered.push(error); });

  assert.equal(count, 1);
  assert.equal(delivered[0].chain[0].message, 'fatal');
  assert.equal(readdirSync(dir).length, 0);
});

/** A sentinel still down when the app restarts must not cost us the crash that took it down. */
test('keeps the report when delivery fails', async () => {
  const dir = scratch();
  spool(dir, sample);

  const count = await drain(dir, async () => { throw new Error('sink unreachable'); });

  assert.equal(count, 0);
  assert.equal(readdirSync(dir).length, 1, 'deleting here would destroy evidence nobody has seen');
});

test('leaves a malformed file alone rather than throwing', async () => {
  const dir = scratch();
  writeFileSync(join(dir, 'broken.json'), '{not json');

  const count = await drain(dir, async () => {});
  assert.equal(count, 0);
});

test('drains a missing directory without error', async () => {
  assert.equal(await drain(join(tmpdir(), 'sentinel-does-not-exist-' + Date.now()), async () => {}), 0);
});

/** A crash loop can produce thousands of reports; the first one explains the rest. */
test('caps the spool so a crash loop cannot fill the disk', () => {
  const dir = scratch();
  for (let i = 0; i < 60; i++) spool(dir, sample);
  assert.ok(readdirSync(dir).length <= 50, `expected the cap to hold, got ${readdirSync(dir).length}`);
});

test('never throws, whatever the destination', () => {
  // A path *inside a regular file* fails with ENOTDIR immediately. (Avoid /proc paths here:
  // mkdirSync blocks indefinitely on some of them rather than erroring.)
  const dir = scratch();
  const notADirectory = join(dir, 'file');
  writeFileSync(notADirectory, 'x');

  assert.doesNotThrow(() => spool(join(notADirectory, 'nested'), sample));
});
