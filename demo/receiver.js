'use strict';

/**
 * A stand-in for the real ingest API. Accepts a POST to any path — same as the real
 * `POST /api/v1/errors/ingest` — so the compose default and `.env.example` both point at that
 * path even though this file does not enforce it.
 *
 * The payload is a union of two shapes, and this file reads both. It validates the fields the real
 * ingest spec requires — repoName, repoOwner, errorMessage, stackTrace — since that's a real
 * conformance check regardless of what else rides along. But it prefers grouping on `fingerprint`
 * when the SDK sent one, over guessing an equivalent from the flattened fields: the SDK already
 * computed the correct key, and there is no reason for a receiver to recompute a worse one when
 * the good one is right there. A receiver that only speaks the bare ingest spec (no `fingerprint`
 * field) falls back to an approximate hash of its own.
 */

const crypto = require('node:crypto');
const http = require('node:http');

/** key -> claim. In a real receiver this is a row, PRIMARY KEY (fingerprint, service_version). */
const claims = new Map();

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/errors') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([...claims.values()], null, 2));
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }

  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({ code: 4002, status: false, message: 'unparseable body' }),
      );
      return;
    }

    const missing = ['repoName', 'repoOwner', 'errorMessage'].filter((key) => !payload[key]);
    if (missing.length > 0 || !Array.isArray(payload.stackTrace) || payload.stackTrace.length === 0) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({ code: 4002, status: false, message: `missing: ${missing.join(', ') || 'stackTrace'}` }),
      );
      return;
    }

    const { occurrenceCount, sources, isNew } = upsert(payload, req.socket.remoteAddress);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 2003,
        status: true,
        message: 'Error event ingested',
        data: { stage: 'INGESTED', status: 'PENDING', occurrenceCount },
      }),
    );
    log(isNew ? 'NEW  ' : 'DUP  ', payload, occurrenceCount, sources);
  });
});

/**
 * The whole of cross-pod deduplication. In SQL: INSERT … ON CONFLICT (key) DO UPDATE.
 *
 * `occurrenceCount` counts true volume, not reports received: `1 + dedup.suppressed` recovers the
 * occurrences a cooldown caught and dropped in-process between this report and the last one, which
 * is exactly the number a bare ingest API (no `dedup` field) has no way to ever learn. A caller not
 * running this SDK sends no `dedup`, and the count degrades to "reports received" for them.
 */
function upsert(payload, remoteAddress) {
  const key = payload.fingerprint ?? approximateHash(payload);
  // service.instance when the SDK sent one; otherwise the connection is the best signal available
  // — the bare ingest spec has no instance/hostname field at all.
  const source = payload.service?.instance ?? remoteAddress;
  const delta = 1 + (payload.dedup?.suppressed ?? 0);

  const existing = claims.get(key);
  if (!existing) {
    const claim = {
      key,
      repoName: payload.repoName,
      repoOwner: payload.repoOwner,
      exceptionType: payload.exceptionType ?? null,
      errorMessage: payload.errorMessage,
      stackTrace: payload.stackTrace,
      commitHash: payload.commitHash ?? null,
      branchName: payload.branchName ?? null,
      stage: 'INGESTED',
      status: 'PENDING',
      occurrenceCount: delta,
      // Not part of the real domain model — this file's own count of POSTs received, kept
      // separate from occurrenceCount now that the latter reconstructs true volume rather than
      // just counting reports.
      reports: 1,
      lastOccurredAt: payload.occurredAt ?? new Date().toISOString(),
      sources: [source],
    };
    claims.set(key, claim);
    return { occurrenceCount: delta, reports: 1, sources: claim.sources, isNew: true };
  }

  existing.occurrenceCount += delta;
  existing.reports += 1;
  existing.lastOccurredAt = payload.occurredAt ?? new Date().toISOString();
  if (!existing.sources.includes(source)) {
    existing.sources.push(source);
  }
  return { occurrenceCount: existing.occurrenceCount, reports: existing.reports, sources: existing.sources, isNew: false };
}

/**
 * Only reached when a caller didn't send `fingerprint` — e.g. a client speaking the bare ingest
 * spec with none of this SDK's extra fields. Loose on purpose: not the SDK's real normalizer, just
 * digits stripped, good enough for demo grouping.
 */
function approximateHash(payload) {
  const top = payload.stackTrace[0] ?? {};
  const normalized = String(payload.errorMessage ?? '').replace(/\d+/g, '<NUM>');
  return crypto
    .createHash('sha256')
    .update([payload.exceptionType ?? '', normalized, top.fileName, top.lineNumber].join('|'))
    .digest('hex')
    .slice(0, 16);
}

function log(verdict, payload, occurrenceCount, sources) {
  const top = payload.stackTrace[0] ?? {};
  process.stdout.write(
    `${verdict} x${String(occurrenceCount).padStart(3)}  ${String(sources.length).padStart(2)} src  ` +
      `${payload.exceptionType ?? '?'}: ${String(payload.errorMessage).slice(0, 40)}  ` +
      `@ ${top.fileName}:${top.lineNumber}\n`,
  );
}

const port = Number(process.env.PORT || 9000);
server.listen(port, () => {
  process.stdout.write(`receiver listening on :${port}  (POST /api/v1/errors/ingest, GET /errors)\n`);
});
