'use strict';

/**
 * A stand-in for the real ingest API, so the demo runs with no backend.
 *
 * Mirrors `POST /api/v1/errors/ingest` as documented: the same required fields, the same 4002
 * validation rules, the same 2003 response envelope. It accepts a POST to any path rather than
 * enforcing one, so pointing the SDK at `/api/v1/errors/ingest` works without a router here.
 *
 * The real API computes an `errorHash` server-side for deduplication and does not disclose the
 * algorithm. This approximates one — enough to show grouping happening, not an attempt to match.
 */

const crypto = require('node:crypto');
const http = require('node:http');

/** errorHash -> ErrorEvent. In the real API this is a Mongo document. */
const events = new Map();

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/errors') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([...events.values()], null, 2));
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }

  // 4023 / 4024 in the real API. Only checked for presence here — there is no project to
  // authenticate against — but checked at all, so a missing key fails the same way it would live.
  if (!req.headers['x-api-key']) {
    return fail(res, 4023, 'API key missing');
  }

  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return fail(res, 4002, 'unparseable body');
    }

    const invalid = validate(payload);
    if (invalid) {
      return fail(res, 4002, invalid);
    }

    const event = upsert(payload);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 2003,
        status: true,
        message: 'Error event ingested',
        data: {
          stage: event.stage,
          status: event.status,
          occurrenceCount: event.occurrenceCount,
        },
      }),
    );
    log(event);
  });
});

/** The documented 4002 rules, verbatim. */
function validate(payload) {
  for (const field of ['repoName', 'repoOwner', 'errorMessage']) {
    if (!payload[field] || String(payload[field]).trim() === '') {
      return `${field} is blank or missing`;
    }
  }
  if (!Array.isArray(payload.stackTrace) || payload.stackTrace.length === 0) {
    return 'stackTrace is missing or empty';
  }
  if (payload.stackTrace.some((frame) => !frame || !frame.fileName)) {
    return 'a stackTrace frame is missing fileName';
  }
  return null;
}

/** Dedup by errorHash, exactly what `occurrenceCount` counts in the domain model. */
function upsert(payload) {
  const errorHash = hashOf(payload);
  const existing = events.get(errorHash);

  if (existing) {
    existing.occurrenceCount += 1;
    existing.lastOccurredAt = payload.occurredAt ?? new Date().toISOString();
    existing.isNew = false;
    return existing;
  }

  const event = {
    errorHash,
    repoName: payload.repoName,
    repoOwner: payload.repoOwner,
    errorMessage: payload.errorMessage,
    exceptionType: payload.exceptionType ?? null,
    stackTrace: payload.stackTrace,
    rawTrace: payload.rawTrace ?? null,
    commitHash: payload.commitHash ?? null,
    branchName: payload.branchName ?? null,
    occurredAt: payload.occurredAt ?? new Date().toISOString(),
    stage: 'INGESTED',
    status: 'PENDING',
    occurrenceCount: 1,
    lastOccurredAt: payload.occurredAt ?? new Date().toISOString(),
    prUrl: null,
    isNew: true,
  };
  events.set(errorHash, event);
  return event;
}

/**
 * Stand-in for the real server-side hash. Digits are stripped from the message so `Order 88213 not
 * found` and `Order 90114 not found` group together — without that, every order id would be its
 * own event and dedup would be meaningless.
 */
function hashOf(payload) {
  const top = payload.stackTrace[0] ?? {};
  const normalized = String(payload.errorMessage).replace(/\d+/g, '<NUM>');
  return crypto
    .createHash('sha256')
    .update(
      [payload.repoOwner, payload.repoName, payload.exceptionType ?? '', normalized, top.fileName, top.lineNumber].join('|'),
    )
    .digest('hex')
    .slice(0, 16);
}

function fail(res, code, message) {
  res.writeHead(code === 4023 ? 401 : 400, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code, status: false, message }));
}

function log(event) {
  const top = event.stackTrace[0] ?? {};
  process.stdout.write(
    `${event.isNew ? 'NEW  ' : 'DUP  '} ${event.errorHash}  x${String(event.occurrenceCount).padStart(3)}  ` +
      `${event.exceptionType ?? '?'}: ${String(event.errorMessage).slice(0, 44)}  ` +
      `@ ${top.fileName}:${top.lineNumber}\n`,
  );
}

const port = Number(process.env.PORT || 9000);
server.listen(port, () => {
  process.stdout.write(`receiver listening on :${port}  (POST /api/v1/errors/ingest, GET /errors)\n`);
});
