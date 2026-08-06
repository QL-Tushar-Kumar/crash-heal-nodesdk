import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { fingerprint } from '../src/fingerprint';
import { HttpTransport, type HttpTransportOptions } from '../src/transport';
import type { CapturedError } from '../src/types';

/**
 * The wire payload is a union of two shapes: the flattened, single-exception fields a receiver's
 * ingest API is likely to require (`repoName`/`errorMessage`/`stackTrace`/…), and everything this
 * library already recorded before any particular ingest API existed (`service`, `fingerprint`,
 * `dedup`, the full cause chain). Nothing gets dropped on the assumption a receiver only wants one
 * shape — an unknown field costs a receiver nothing to ignore, and it's the only place some of this
 * (the fingerprint, the in-process dedup counts) is ever recorded.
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
async function roundTrip(
  options: Partial<HttpTransportOptions>,
  error: CapturedError = captured(),
): Promise<{ headers: http.IncomingHttpHeaders; body: any }> {
  let received: { headers: http.IncomingHttpHeaders; body: any } | undefined;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      received = { headers: req.headers, body: JSON.parse(raw) };
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({ code: 2003, status: true, data: { occurrenceCount: 1 } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as { port: number };

  const transport = new HttpTransport({
    webhookUrl: `http://127.0.0.1:${port}/ingest`,
    serviceName: 'orders-api',
    serviceVersion: '2.1.0',
    ...options,
  });
  const ok = await transport.send(error);
  server.close();
  assert.equal(ok, true, 'expected the listener to accept the payload');
  return received!;
}

test('repoName/repoOwner are parsed from a GitHub repository URL', async () => {
  const { body } = await roundTrip({ repository: 'https://github.com/QL-Tushar-Kumar/orders-api' });

  assert.equal(body.repoOwner, 'QL-Tushar-Kumar');
  assert.equal(body.repoName, 'orders-api');
  // Also kept, in `service`, alongside the flattened top-level fields.
  assert.equal(body.service.repository, 'https://github.com/QL-Tushar-Kumar/orders-api');
});

test('an explicit repoName/repoOwner wins over a parsed one', async () => {
  const { body } = await roundTrip({
    repository: 'https://github.com/wrong-owner/wrong-repo',
    repoOwner: 'QL-Tushar-Kumar',
    repoName: 'orders-api',
  });

  assert.equal(body.repoOwner, 'QL-Tushar-Kumar');
  assert.equal(body.repoName, 'orders-api');
});

test('a non-GitHub repository URL leaves repoName/repoOwner unset rather than guessing', async () => {
  const { body } = await roundTrip({ repository: 'https://gitlab.com/team/orders-api' });

  assert.equal(body.repoOwner, undefined);
  assert.equal(body.repoName, undefined);
});

test('sends the root cause as errorMessage/exceptionType, and the full chain as rawTrace and error.chain', async () => {
  const { body } = await roundTrip({});

  assert.equal(body.errorMessage, 'Order 88213 not found');
  assert.equal(body.exceptionType, 'Error');
  assert.match(body.rawTrace, /Error: Order 88213 not found/);
  assert.match(body.rawTrace, /at loadOrder \(src\/orders\.js:41\)/);
  assert.equal(body.error.chain[0].message, 'Order 88213 not found');
});

test('stackTrace carries fileName/lineNumber/functionName, innermost frame first', async () => {
  const { body } = await roundTrip({});

  assert.deepEqual(body.stackTrace[0], {
    fileName: 'src/orders.js',
    lineNumber: 41,
    functionName: 'loadOrder',
  });
});

test('a frameless error still sends a non-empty stackTrace, since an ingest API may require one', async () => {
  const frameless = captured();
  frameless.chain[0].frames = [];
  const { body } = await roundTrip({}, frameless);

  assert.ok(Array.isArray(body.stackTrace) && body.stackTrace.length > 0);
  assert.equal(body.stackTrace[0].fileName, 'unknown');
});

test('carries commitHash/branchName top-level and service.commit/service.branch, so nothing has to pick one home', async () => {
  const { body } = await roundTrip({
    commit: '9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d',
    branch: 'main',
  });

  assert.equal(body.commitHash, '9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d');
  assert.equal(body.branchName, 'main');
  assert.equal(body.service.commit, '9f2c4a1e8b7d6035f1a2b3c4d5e6f7089a0b1c2d');
  assert.equal(body.service.branch, 'main');
});

test('omits commitHash/branchName rather than inventing them when unset', async () => {
  const { body } = await roundTrip({});

  assert.equal(body.commitHash, undefined);
  assert.equal(body.branchName, undefined);
});

test('sends X-Api-Key when configured, and omits the header entirely otherwise', async () => {
  const withKey = await roundTrip({ apiKey: 'proj_123.secret_abc' });
  assert.equal(withKey.headers['x-api-key'], 'proj_123.secret_abc');

  const withoutKey = await roundTrip({});
  assert.equal(withoutKey.headers['x-api-key'], undefined);
});

test('still carries the service name/version headers, unchanged from before', async () => {
  const { headers, body } = await roundTrip({});

  assert.equal(headers['x-crash-heal-service'], 'orders-api');
  assert.equal(headers['x-crash-heal-service-version'], '2.1.0');
  assert.equal(body.service.name, 'orders-api');
  assert.equal(body.service.version, '2.1.0');
});

/**
 * `roundTrip` sends a `CapturedError` straight through, bypassing the dedup gate in index.ts that
 * normally stamps `fingerprint` on before delivery — so this constructs one already stamped, the
 * shape a real send always has.
 */
test('when the payload carries a fingerprint, it also arrives as a header', async () => {
  const stamped: CapturedError = { ...captured(), fingerprint: 'abc123' };
  const { headers, body } = await roundTrip({}, stamped);

  assert.equal(headers['x-crash-heal-fingerprint'], 'abc123');
  assert.equal(body.fingerprint, 'abc123');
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
