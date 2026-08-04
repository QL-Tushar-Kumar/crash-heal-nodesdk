import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CapturedError } from './types';

/** A crash loop must not fill the disk. Oldest wins: the first crash explains the rest. */
const MAX_SPOOLED = 50;

export function defaultSpoolDir(): string {
  return join(tmpdir(), 'sentinel-node-spool');
}

/**
 * Writes a crash report to disk **synchronously**.
 *
 * This is the only way a fatal error survives. Measured: an async POST started from
 * `uncaughtExceptionMonitor` never arrives — the process is torn down before the socket completes,
 * and the receiver gets nothing. A blocking write completes, so the report is on disk before the
 * process dies and is delivered by the next start.
 *
 * Every failure path is swallowed. A full or read-only disk must not turn a crash that was going to
 * be reported into a second crash inside the reporter.
 */
export function spool(dir: string, error: CapturedError): void {
  try {
    mkdirSync(dir, { recursive: true });
    if (readdirSync(dir).length >= MAX_SPOOLED) return;

    const name = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
    writeFileSync(join(dir, name), JSON.stringify(error));
  } catch {
    // Nothing useful to do here; the process is already ending.
  }
}

/**
 * Delivers anything left by a previous run, and removes only what was actually accepted.
 *
 * Called once at startup. Delivery has to report an explicit success rather than merely resolve:
 * the transport is contractually forbidden from rejecting — telemetry must not be able to break its
 * host — so awaiting it says nothing about whether anything arrived. Treating resolution as success
 * deleted every spooled crash on the following start whether or not sentinel was reachable, and
 * logged them as delivered, destroying precisely the reports this file exists to protect.
 */
export async function drain(
  dir: string,
  send: (error: CapturedError) => Promise<boolean | void>,
): Promise<number> {
  let delivered = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return 0; // no spool directory yet, which is the normal case
  }

  for (const entry of entries) {
    const path = join(dir, entry);
    try {
      const error = JSON.parse(readFileSync(path, 'utf8')) as CapturedError;
      if ((await send(error)) === false) {
        continue; // still unreachable — keep it for the next start
      }
      rmSync(path, { force: true });
      delivered++;
    } catch {
      // Malformed file. Left in place rather than deleting evidence of a crash nobody has seen.
    }
  }
  return delivered;
}
