import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { fingerprint } from '../src/fingerprint';
import { HttpTransport } from '../src/transport';
import type { CapturedError } from '../src/types';

/**
 * Where a fix branch gets cut from.
 *
 * A fixer agent needs three things to act on a report: which repository, which commit was actually
 * running, and which branch to base the fix on. The commit is the load-bearing one — by the time an
 * agent reacts, the branch head has usually moved, so branching from the head means fixing code
 * that is not what crashed.
 */

function captured(): CapturedError {
  return {
    chain: [
      {
        type: 'Error',
        message: 'Order 88213 not found',
        code: null,
        properties: {},
        suppressed: false,
        frames: [
          {
            declaringClass: null,
            method: 'loadOrder',
            file: 'src/orders.js',
            line: 41,
            column: 7,
            applicationCode: true,
            native: false,
            sourceMapped: false,
            async: false,
            codeFrame: null,
            package: null,
          },
        ],
      },
    ],
    mechanism: 'handled',
    timestamp: new Date().toISOString(),
    context: {},
  };
}

/** Starts a listener, sends one payload through the real transport, returns what arrived. */
async function roundTrip(options: Record<string, unknown>): Promise<any> {
  const received: any[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(202).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as { port: number };

  const transport = new HttpTransport({
    webhookUrl: `http://127.0.0.1:${port}/v1/errors`,
    serviceName: 'orders-api',
    serviceVersion: '2.1.0',
    ...options,
  } as any);

  const ok = await transport.send(captured());
  server.close();
  assert.equal(ok, true, 'expected the listener to accept the payload');
  return received[0];
}

test('carries repository, commit and branch so a fix branch has a base', async () => {
  const payload = await roundTrip({
    repository: 'https://github.com/QL-Tushar-Kumar/orders-api',
    commit: '9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d',
    branch: 'main',
  });

  assert.equal(payload.service.repository, 'https://github.com/QL-Tushar-Kumar/orders-api');
  assert.equal(payload.service.commit, '9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d');
  assert.equal(payload.service.branch, 'main');
});

test('omits provenance rather than inventing it when the deployment did not supply it', async () => {
  const payload = await roundTrip({});

  assert.equal(payload.service.commit, undefined);
  assert.equal(payload.service.branch, undefined);
  // A wrong SHA is worse than none: an agent would check out code that never ran.
  assert.equal(payload.service.name, 'orders-api');
});

/**
 * The guarantee that makes provenance safe to send. If any of it reached the hash, the same defect
 * would claim separately per branch and per deploy — one bug, a new webhook every release.
 */
test('branch and commit never enter the fingerprint', () => {
  const key = fingerprint(captured().chain);
  const inputs = [key.rootCauseType, key.normalizedMessage, ...key.topFrames].join('|');

  assert.ok(!inputs.includes('main'));
  assert.ok(!inputs.includes('9f2c4a1e'));
  // Same chain, and the hash is a pure function of it — provenance is not an argument at all.
  assert.equal(key.hash, fingerprint(captured().chain).hash);
});
