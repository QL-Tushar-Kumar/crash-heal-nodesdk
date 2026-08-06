'use strict';

/**
 * A stand-in for the server that receives reports — roughly forty lines of real logic.
 *
 * This exists to make the demo runnable on its own, and to be the smallest honest statement of what
 * a receiver has to do now that dedup happens in the pod. The SDK has already collapsed repeats
 * inside each process; what arrives here is one report per defect *per pod*, and the only thing
 * needed to finish the job is an upsert keyed on `fingerprint`.
 *
 * In a real receiver the Map below is a table and `claims` is a row per (fingerprint, version).
 * Everything else — the HTTP, the JSON — stays this small. What it is deliberately NOT is the
 * claim lifecycle: cooldown across the fleet, max attempts, "a PR was opened for this key at 1.0.3
 * and it came back". That is the part with real design in it, and it belongs wherever the fixer
 * agent is driven from.
 */

const http = require('node:http');

/** fingerprint -> claim. In a real receiver: one row, PRIMARY KEY (fingerprint, service_version). */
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
    // Always accept. A receiver that 500s makes the reporting library retry or spool, and a
    // telemetry backlog is a bad way to find out the receiver has a bug.
    res.writeHead(202).end();

    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      process.stderr.write('[receiver] unparseable body\n');
      return;
    }
    upsert(payload);
  });
});

/** The whole of cross-pod deduplication. In SQL: INSERT … ON CONFLICT (fingerprint) DO UPDATE. */
function upsert(payload) {
  // No fingerprint means the reporter has dedup disabled. Group on the key's inputs instead of
  // dropping the report — an un-fingerprinted error is still an error.
  const key = payload.fingerprint ?? (payload.fingerprintInputs ?? []).join('|') ?? 'unknown';

  // The reporter counts every occurrence it saw, including the ones it suppressed. Adding that
  // rather than 1 is what keeps the total honest across the two gates.
  const seen = payload.dedup ? payload.dedup.occurrences : 1;
  const root = rootCauseOf(payload);
  const existing = claims.get(key);

  if (!existing) {
    claims.set(key, {
      fingerprint: key,
      service: payload.service?.name ?? 'unknown',
      version: payload.service?.version ?? 'unknown',
      // Everything an agent needs to check out the code that actually failed and branch from it.
      repository: payload.service?.repository ?? null,
      commit: payload.service?.commit ?? null,
      branch: payload.service?.branch ?? null,
      rootCause: root.type,
      message: root.message,
      where: root.where,
      occurrences: seen,
      pods: [payload.service?.instance ?? 'unknown'],
      firstSeen: payload.dedup?.firstSeen ?? new Date().toISOString(),
      lastSeen: payload.dedup?.lastSeen ?? new Date().toISOString(),
      reports: 1,
    });
    // Novel to the whole fleet: this is the one that would reach the fixer agent.
    log('NEW  ', key, root, seen, 1);
    return;
  }

  existing.occurrences += seen;
  existing.reports += 1;
  existing.lastSeen = payload.dedup?.lastSeen ?? new Date().toISOString();
  const pod = payload.service?.instance ?? 'unknown';
  if (!existing.pods.includes(pod)) {
    existing.pods.push(pod);
  }
  // Already claimed. No webhook — this is the duplicate a per-pod gate cannot see, because it
  // came from a different pod or from the same pod after a restart.
  log('DUP  ', key, root, seen, existing.pods.length);
}

function rootCauseOf(payload) {
  const chain = payload.error?.chain ?? [];
  const causes = chain.filter((link) => !link.suppressed);
  const root = causes[causes.length - 1];
  if (!root) {
    return { type: 'unknown', message: '', where: '' };
  }
  const frame = (root.frames ?? []).find((f) => f.applicationCode) ?? (root.frames ?? [])[0];
  return {
    type: root.type,
    message: root.message,
    where: frame ? `${frame.file}:${frame.line}` : '',
  };
}

function log(verdict, key, root, seen, pods) {
  process.stdout.write(
    `${verdict} ${key}  x${String(seen).padStart(3)}  ${String(pods).padStart(2)} pod(s)  ` +
      `${root.type}: ${String(root.message).slice(0, 48)}  @ ${root.where}\n`,
  );
}

const port = Number(process.env.PORT || 9000);
server.listen(port, () => {
  process.stdout.write(`receiver listening on :${port}  (POST /v1/errors, GET /errors)\n`);
});
