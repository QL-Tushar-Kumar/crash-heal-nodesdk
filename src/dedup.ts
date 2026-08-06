/**
 * The in-process claim table: one entry per fingerprint, per pod, per process lifetime.
 *
 * This is what collapses volume without a server in the middle. Nearly all of the volume in a
 * production error stream is the *same defect repeating inside one process* — a broken route hit a
 * thousand times an hour — and that part needs no coordination to suppress. What is left after this
 * gate is one report per defect per pod, so a fleet of N pods still produces N reports for one
 * defect. Collapsing those N to 1 needs a table that outlives the pod, which is the receiver's job:
 * every payload carries `fingerprint`, so the receiver dedups with a single upsert on that column.
 *
 * Three things this deliberately cannot do, because a per-pod table has no way to:
 *
 *   - **Survive a restart.** A crash-looping pod reports again on every boot, which is exactly when
 *     volume is highest. `occurrences` and `firstSeen` travel on the payload so the receiver can
 *     tell a re-report from a new defect.
 *   - **Enforce a cooldown across the fleet.** Ours is per process; two pods hitting the same defect
 *     report independently.
 *   - **Remember that a fix was already attempted.** "A PR was opened for this fingerprint at
 *     v1.0.3 and it came back" is claim history, not dedup, and it has to live at the receiver.
 */

export interface DedupOptions {
  /**
   * How long a reported fingerprint stays suppressed. Default 15 minutes.
   *
   * Not zero-forever: a defect reported once at 09:00 and still firing at 17:00 would otherwise
   * never be mentioned again for the life of the pod, and a receiver that dropped the first report
   * would never learn of it. Re-reporting on a cooldown also carries the accumulated count, which
   * is how the receiver learns the volume behind a defect.
   */
  cooldownMs?: number;
  /**
   * Distinct fingerprints tracked before the least-recently-seen is evicted. Default 500.
   *
   * A bound is not optional. The key includes a normalised message, and a normaliser that misses a
   * varying token turns every occurrence into a new entry — an unbounded map here would then be a
   * memory leak inside the library that is supposed to be watching for them.
   */
  maxEntries?: number;
}

/** What travels on the payload so the receiver can finish the job. */
export interface DedupInfo {
  /** Occurrences seen in this process since `firstSeen`, including the ones never sent. */
  occurrences: number;
  firstSeen: string;
  lastSeen: string;
  /** Occurrences dropped by this gate since the last report. */
  suppressed: number;
}

export interface DedupDecision extends DedupInfo {
  /** True when this occurrence should be reported: first sighting, or the cooldown has elapsed. */
  report: boolean;
}

interface Entry {
  firstSeen: number;
  lastSeen: number;
  occurrences: number;
  reportedAt: number;
  suppressedSinceReport: number;
}

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 500;

export class DedupStore {
  private readonly cooldownMs: number;
  private readonly maxEntries: number;
  // Insertion order is the eviction order. Touching an entry deletes and re-sets it, which moves it
  // to the end, so the first key is always the least recently seen.
  private readonly entries = new Map<string, Entry>();

  constructor(options: DedupOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  }

  /**
   * Records one occurrence and decides whether it should be reported.
   *
   * Synchronous and allocation-light on purpose: this runs on the error path of a live service,
   * including inside `uncaughtExceptionMonitor`, where there is no opportunity to await anything.
   */
  record(fingerprint: string, now = Date.now()): DedupDecision {
    const existing = this.entries.get(fingerprint);

    if (!existing) {
      const entry: Entry = {
        firstSeen: now,
        lastSeen: now,
        occurrences: 1,
        reportedAt: now,
        suppressedSinceReport: 0,
      };
      this.entries.set(fingerprint, entry);
      this.evictIfNeeded();
      return { report: true, occurrences: 1, suppressed: 0, ...stamps(entry) };
    }

    this.entries.delete(fingerprint);
    existing.occurrences += 1;
    existing.lastSeen = now;

    const cooled = now - existing.reportedAt >= this.cooldownMs;
    let suppressed: number;

    if (cooled) {
      // Report the backlog with it: the receiver gets one payload that says "and 402 more".
      suppressed = existing.suppressedSinceReport;
      existing.reportedAt = now;
      existing.suppressedSinceReport = 0;
    } else {
      existing.suppressedSinceReport += 1;
      suppressed = existing.suppressedSinceReport;
    }

    this.entries.set(fingerprint, existing);
    return {
      report: cooled,
      occurrences: existing.occurrences,
      suppressed,
      ...stamps(existing),
    };
  }

  /** Distinct fingerprints currently tracked. Exposed for tests and for a health endpoint. */
  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) {
        return;
      }
      this.entries.delete(oldest.value);
    }
  }
}

function stamps(entry: Entry): { firstSeen: string; lastSeen: string } {
  return {
    firstSeen: new Date(entry.firstSeen).toISOString(),
    lastSeen: new Date(entry.lastSeen).toISOString(),
  };
}
