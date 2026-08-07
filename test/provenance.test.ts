import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { fingerprint } from '../src/fingerprint';
import { HttpTransport, type HttpTransportOptions } from '../src/transport';
import type { CapturedError } from '../src/types';

/**
 * The wire payload is the ingest API's documented fields, exactly — no more.
 *
 * The library captures a great deal the API has no slot for: the full cause chain, per-frame
 * properties, code frames, package attribution, the fingerprint, the in-process dedup counts. All
 * of it is still built and still reaches `onCapture`; it simply does not travel here. Adding
 * fields the spec does not list is a request the receiver may reject outright rather than ignore,
 * so the assertion that the key set is *exactly* right is the point of the first test below.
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
    timestamp: '2026-08-06T09:15:00.000Z',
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
        JSON.stringify({
          code: 2003,
          status: true,
          message: 'Error event ingested',
          data: { stage: 'INGESTED', status: 'PENDING', occurrenceCount: 1 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as { port: number };

  const transport = new HttpTransport({
    webhookUrl: `http://127.0.0.1:${port}/api/v1/errors/ingest`,
    ...options,
  });
  const ok = await transport.send(error);
  server.close();
  assert.equal(ok, true, 'expected the listener to accept the payload');
  return received!;
}

/**
 * The contract, asserted as an exact key set rather than field-by-field. An extra key here is not
 * harmless: an ingest API that validates strictly rejects the whole request over it, which would
 * take error reporting down silently.
 */
test('sends exactly the ingest API fields, and nothing else', async () => {
  const { body } = await roundTrip({
    repository: 'https://github.com/quokka-labs-llp/crash-heal-backend',
    commit: 'a1b2c3d4',
    branch: 'main',
  });

  assert.deepEqual(Object.keys(body).sort(), [
    'branchName',
    'commitHash',
    'errorMessage',
    'exceptionType',
    'occurredAt',
    'rawTrace',
    'repoName',
    'repoOwner',
    'stackTrace',
  ]);
});

test('fills the required fields from the root cause', async () => {
  const { body } = await roundTrip({ repository: 'https://github.com/you/orders-api' });

  assert.equal(body.repoName, 'orders-api');
  assert.equal(body.repoOwner, 'you');
  assert.equal(body.errorMessage, 'Order 88213 not found');
  assert.equal(body.exceptionType, 'Error');
  assert.equal(body.occurredAt, '2026-08-06T09:15:00.000Z');
});

test('stackTrace frames carry fileName/lineNumber/functionName, innermost first', async () => {
  const { body } = await roundTrip({});

  assert.deepEqual(body.stackTrace[0], {
    fileName: 'src/orders.js',
    lineNumber: 41,
    functionName: 'loadOrder',
  });
});

/**
 * `stackTrace` is required with at least one item, and every frame requires `fileName` — a report
 * that violates either is a 4002, so the transport must never emit one. Frames without a file are
 * dropped, and an error left with none at all still sends a placeholder.
 */
test('never emits a stackTrace the API would reject', async () => {
  const frameless = captured();
  frameless.chain[0].frames = [];
  const { body } = await roundTrip({}, frameless);

  assert.ok(Array.isArray(body.stackTrace) && body.stackTrace.length > 0);
  for (const frame of body.stackTrace) {
    assert.ok(frame.fileName, 'every frame must have a fileName');
  }
});

test('the whole cause chain survives in rawTrace, since only the root cause fills the other fields', async () => {
  const wrapped = captured();
  wrapped.chain.unshift({
    type: 'ServiceError',
    message: 'order lookup failed',
    code: null,
    properties: {},
    suppressed: false,
    frames: [],
  });
  const { body } = await roundTrip({}, wrapped);

  // The flattened fields describe the root cause…
  assert.equal(body.errorMessage, 'Order 88213 not found');
  // …and rawTrace is the only place the wrapper is still visible.
  assert.match(body.rawTrace, /ServiceError: order lookup failed/);
  assert.match(body.rawTrace, /Caused by: Error: Order 88213 not found/);
  assert.match(body.rawTrace, /at loadOrder \(src\/orders\.js:41\)/);
});

test('repoName/repoOwner parse from a GitHub URL, and an explicit pair wins', async () => {
  const parsed = await roundTrip({ repository: 'git@github.com:quokka-labs-llp/crash-heal-backend.git' });
  assert.equal(parsed.body.repoOwner, 'quokka-labs-llp');
  assert.equal(parsed.body.repoName, 'crash-heal-backend');

  const explicit = await roundTrip({
    repository: 'https://github.com/wrong-owner/wrong-repo',
    repoOwner: 'quokka-labs-llp',
    repoName: 'crash-heal-backend',
  });
  assert.equal(explicit.body.repoOwner, 'quokka-labs-llp');
  assert.equal(explicit.body.repoName, 'crash-heal-backend');
});

test('a non-GitHub repository URL leaves repoName/repoOwner unset rather than guessing', async () => {
  const { body } = await roundTrip({ repository: 'https://gitlab.com/team/orders-api' });

  assert.equal(body.repoName, undefined);
  assert.equal(body.repoOwner, undefined);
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

/**
 * The fingerprint still drives the in-process dedup gate — it just has no field in this payload.
 * This is the guarantee that keeps it worth computing: if provenance reached the hash, the same
 * defect would claim separately per branch and per deploy.
 */
test('branch and commit never enter the fingerprint', () => {
  const key = fingerprint(captured().chain);
  const inputs = [key.rootCauseType, key.normalizedMessage, ...key.topFrames].join('|');

  assert.ok(!inputs.includes('main'));
  assert.ok(!inputs.includes('a1b2c3d4'));
  assert.equal(key.hash, fingerprint(captured().chain).hash);
});
