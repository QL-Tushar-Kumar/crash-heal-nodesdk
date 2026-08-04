import { framesFor, type FrameOptions } from './frames';
import { extraProperties } from './properties';
import type { ExceptionInfo } from './types';

/** A malicious or merely careless `cause` graph must not hang the process. */
const MAX_DEPTH = 10;
/** AggregateError.errors is unbounded; Promise.any over a large list would flood the payload. */
const MAX_AGGREGATED = 5;

/**
 * Anything can be thrown in JavaScript — strings, plain objects, undefined. Normalising here means
 * nothing downstream has to defend against it.
 */
function describe(thrown: unknown): { type: string; message: string; code: string | null } {
  if (thrown instanceof Error) {
    return {
      type: thrown.name || thrown.constructor?.name || 'Error',
      message: thrown.message ?? '',
      // err.code is Node's real error taxonomy — ECONNREFUSED, ER_DUP_ENTRY, ETIMEDOUT.
      // The JVM has no equivalent, and it is a far better classifier key than matching
      // substrings of an English message that a library may reword at any time.
      code: normalizeCode((thrown as { code?: unknown }).code),
    };
  }
  if (typeof thrown === 'string') {
    return { type: 'ThrownString', message: thrown, code: null };
  }
  if (thrown === null || thrown === undefined) {
    return { type: 'ThrownNullish', message: String(thrown), code: null };
  }
  let message: string;
  try {
    message = JSON.stringify(thrown) ?? String(thrown);
  } catch {
    message = '[unserialisable]';
  }
  return { type: 'ThrownValue', message, code: null };
}

/**
 * Accepts a numeric error code as readily as a string one.
 *
 * Node's own codes are strings — ECONNREFUSED, ER_DUP_ENTRY — but plenty of clients number theirs:
 * Twilio raises `code: 21211` for an invalid phone number, MongoDB numbers its server errors, and
 * `errno` is numeric everywhere. Accepting only strings silently discarded the single most
 * identifying field on those errors, leaving the classifier and the fixer agent with nothing but
 * prose. Measured against twilio 6.0.2: `code` arrived as `null` before this.
 */
function normalizeCode(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function link(thrown: unknown, suppressed: boolean, options: FrameOptions): ExceptionInfo {
  const { type, message, code } = describe(thrown);
  return {
    type,
    message,
    code,
    properties: extraProperties(thrown),
    frames: thrown instanceof Error ? framesFor(thrown, options) : [],
    suppressed,
  };
}

/**
 * Flattens a thrown value into its cause chain, outermost first.
 *
 * This is the part that has no honest string-parsing equivalent. Java's printStackTrace() writes
 * the whole chain into one blob, so sentinel's JVM path can recover it with regex. In V8, `err.stack` is
 * *only that error* — `err.cause` (Node 16.9+) is a separate live object that never appears in the
 * string. Anyone reading `exception.stacktrace` off an OTLP record therefore cannot see the cause
 * chain at all, and sentinel's fingerprint is built on the root cause. Walking the objects is the
 * only way to get it right.
 */
export function buildChain(thrown: unknown, options: FrameOptions): ExceptionInfo[] {
  const chain: ExceptionInfo[] = [];
  const seen = new Set<unknown>();
  let current: unknown = thrown;

  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (current === undefined && depth > 0) break;
    if (typeof current === 'object' && current !== null) {
      if (seen.has(current)) break; // cyclic cause graph
      seen.add(current);
    }

    chain.push(link(current, false, options));

    // AggregateError members are parallel failures, not a deeper cause. They are marked
    // suppressed so sentinel's root-cause selection skips them — the same treatment the JVM path
    // gives Reactor's OnAssemblyException, which otherwise hijacks the fingerprint.
    if (current instanceof AggregateError && Array.isArray(current.errors)) {
      for (const member of current.errors.slice(0, MAX_AGGREGATED)) {
        chain.push(link(member, true, options));
      }
    }

    const cause = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
    if (cause === undefined) break;
    current = cause;
  }

  return chain;
}

/** The last non-suppressed link — what gets fingerprinted and classified. */
export function rootCause(chain: ExceptionInfo[]): ExceptionInfo | null {
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!chain[i].suppressed) return chain[i];
  }
  return null;
}
