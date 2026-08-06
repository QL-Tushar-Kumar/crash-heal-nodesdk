/**
 * Shared extraction for logger integrations.
 *
 * The HTTP integrations sit in a framework's error path, where the error arrives as an argument.
 * Loggers are different: the error is somewhere *inside* a log record whose shape depends on which
 * of several idioms the caller used. So the work here is finding the real `Error` object, and
 * refusing to invent one when it is not there.
 *
 * That refusal is the important part. `framesFor` reads V8 CallSites captured at construction, so
 * fabricating an `Error` from a formatted stack string would produce frames pointing at this file
 * rather than at the defect — sending a fixer agent to open `src/integrations/logger.ts`. Reporting
 * nothing is the honest failure; reporting the wrong file is not.
 */

/**
 * Levels meaning "something failed", spanning winston's npm scale (`error`) and its syslog one
 * (`crit`, `alert`, `emerg`), plus pino's `fatal`. Anything below is a log, not a defect.
 */
export const DEFAULT_LEVELS = ['error', 'fatal', 'crit', 'alert', 'emerg'];

/** Log messages are prose written for humans and occasionally very long; this is context, not payload. */
const MAX_MESSAGE = 500;

/** Properties that conventionally hold the error on a structured log record. */
const ERROR_KEYS = ['err', 'error', 'exception'];

export interface LogContextInput {
  /** The level name as the logger spells it, not normalised — `crit` stays `crit`. */
  level?: string;
  message?: unknown;
  /** Which library reported this, so a mixed codebase can tell capture paths apart. */
  logger: string;
}

export function logContext(input: LogContextInput): Record<string, unknown> {
  const context: Record<string, unknown> = {
    'log.level': input.level,
    'log.logger': input.logger,
    'log.message': truncate(input.message),
  };

  for (const key of Object.keys(context)) {
    if (context[key] === undefined) delete context[key];
  }
  return context;
}

function truncate(message: unknown): string | undefined {
  if (typeof message !== 'string' || message.length === 0) return undefined;
  return message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message;
}

/**
 * The first real `Error` among the candidates, checking each one's conventional error properties
 * too — `logger.error({ err }, 'failed')` is the canonical pino idiom and the error is one level in.
 *
 * `instanceof` matches `chain.ts` rather than `Error.isError`, so both agree about what an error is.
 * The known cost is cross-realm errors (`vm` contexts, Jest): they degrade to no capture here and
 * to `ThrownValue` there, consistently.
 */
export function findError(candidates: readonly unknown[]): Error | null {
  for (const candidate of candidates) {
    if (candidate instanceof Error) return candidate;
    if (candidate === null || typeof candidate !== 'object') continue;

    for (const key of ERROR_KEYS) {
      const nested = (candidate as Record<string, unknown>)[key];
      if (nested instanceof Error) return nested;
    }
  }
  return null;
}

let warned = false;

/**
 * Warns exactly once per process that a log looked like an error but carried no `Error` object.
 *
 * Once, because the condition is a configuration mistake that then repeats on every error — the
 * warning would otherwise become the noisiest line in the log it is complaining about.
 */
export function warnMissingError(logger: string): void {
  if (warned) return;
  warned = true;
  process.stderr.write(
    `[crash-heal] ${logger}: a log at error level carried a stack but no Error object, so it was not ` +
      'captured. Pass the error itself — logger.error(err) or logger.error("...", err) — rather than ' +
      'a pre-formatted string. See the "Logger integrations" section of the README.\n',
  );
}

/** Tests only. */
export function resetLoggerWarning(): void {
  warned = false;
}
