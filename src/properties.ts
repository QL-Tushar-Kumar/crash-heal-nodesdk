/** Already modelled as first-class fields; re-emitting them here would be noise. */
const STANDARD = new Set(['name', 'message', 'stack', 'cause', 'code', 'errors']);

const MAX_KEYS = 40;
const MAX_VALUE_LENGTH = 512;
const MAX_DEPTH = 2;

/**
 * Extracts everything the error carries beyond the standard fields.
 *
 * Deliberately generic rather than a set of per-library extractors. `pg`, `mysql2`, `zod`, `axios`
 * and `sequelize` all attach their detail as plain own properties, so walking them means a library
 * this file has never heard of still produces useful output.
 *
 * The result is a *flat* map of string values, and that shape is a security decision, not a
 * convenience. A redactor matches key names against `pass|token|secret|auth|…`, and a nested object
 * would hide `config.headers.authorization` from that scan; flattening to dotted keys puts every
 * leaf where such a scan can see it.
 *
 * Values are truncated but never interpreted here. **Nothing in this library redacts them** — that
 * is the receiver's job, and it is a real gap while reports go straight to a webhook: a secret on
 * an error object leaves the process verbatim. Flattening is what makes redacting them tractable
 * wherever it does get done.
 */
export function extraProperties(thrown: unknown): Record<string, string> {
  if (!(thrown instanceof Error)) return {};

  const out: Record<string, string> = {};
  const seen = new Set<object>();
  // The error itself has to be in the cycle set before the walk starts. `err.self = err` and
  // `err.response.error = err` are both real shapes, and without this the walk re-enters the root.
  seen.add(thrown);

  const visit = (value: unknown, prefix: string, depth: number): void => {
    if (Object.keys(out).length >= MAX_KEYS) return;

    // An absent property is not a value. Stringifying it wrote the literal text "undefined" into
    // the payload, which a consumer cannot tell apart from a field that genuinely holds that
    // string — twilio's RestException leaves `status` and `details` unset on most errors, so this
    // was two lines of noise on every one of them. An explicit null is kept: something set it.
    if (value === undefined) return;
    if (value === null) {
      out[prefix] = 'null';
      return;
    }
    if (typeof value === 'function') return;

    if (typeof value === 'object') {
      // Cycle detection tracks the *current path*, not everything ever visited. A global set is
      // the obvious implementation and it is wrong: an object reachable from two sibling branches
      // is shared, not cyclic. Getting this backwards silently discarded a ZodError's `issues` —
      // the one field that makes a validation failure fixable — as "[circular]".
      if (seen.has(value as object)) {
        out[prefix] = '[circular]';
        return;
      }

      // An array of primitives is a value, not a structure, so it is emitted whole and before the
      // depth check. Zod reports the failing field as `issues[n].path` — ['user','email'] — which
      // sits one level too deep and would otherwise flatten to "[object]", losing the only thing
      // that identifies *which* field was invalid.
      if (Array.isArray(value) && value.every(isPrimitive)) {
        out[prefix] = truncate(value.join('.'));
        return;
      }

      if (depth >= MAX_DEPTH) {
        out[prefix] = '[object]';
        return;
      }

      seen.add(value as object);
      if (Array.isArray(value)) {
        // Arrays of validation issues are common (zod, sequelize) and worth keeping whole-ish.
        value.slice(0, 5).forEach((item, index) => visit(item, `${prefix}.${index}`, depth + 1));
      } else {
        for (const key of Object.keys(value as object)) {
          const nested = safeGet(value as Record<string, unknown>, key);
          if (nested === SKIP) continue;
          visit(nested, `${prefix}.${key}`, depth + 1);
        }
      }
      seen.delete(value as object);
      return;
    }

    out[prefix] = truncate(String(value));
  };

  for (const key of Object.getOwnPropertyNames(thrown)) {
    if (STANDARD.has(key)) continue;
    if (Object.keys(out).length >= MAX_KEYS) break;
    const value = safeGet(thrown as unknown as Record<string, unknown>, key);
    if (value === SKIP) continue;
    visit(value, key, 0);
  }

  return out;
}

/** Sentinel value: distinguishes "the getter threw" from a property that is genuinely undefined. */
const SKIP = Symbol('skip');

/**
 * Reads a property without trusting it.
 *
 * Getters run arbitrary user code, and an ORM or HTTP client that throws from one would otherwise
 * propagate out of the error reporter — turning a report into a second, worse failure at exactly
 * the moment the process is already in trouble.
 */
function safeGet(target: Record<string, unknown>, key: string): unknown {
  try {
    return target[key];
  } catch {
    return SKIP;
  }
}

function isPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

function truncate(value: string): string {
  return value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}…[truncated]` : value;
}
