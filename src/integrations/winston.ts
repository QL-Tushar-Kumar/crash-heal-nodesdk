import { captureError } from '../index';
import { safely } from './http';
import { DEFAULT_LEVELS, findError, logContext, warnMissingError } from './logger';

/** Where winston stashes the extra arguments of `logger.error('msg', err)`. @see triple-beam */
const SPLAT = Symbol.for('splat');

export interface WinstonOptions {
  /**
   * Level names to capture, as winston spells them. Defaults to error and worse on both the npm and
   * syslog scales. Widen it for a custom level scale.
   */
  levels?: string[];
}

/**
 * Winston listener, for winston 3.
 *
 * ```ts
 * logger.on('data', winstonErrorListener());
 * ```
 *
 * A `data` listener rather than a custom transport, for two reasons. It needs no `winston-transport`
 * subclass, so this package stays dependency-free; and it is observation-only — measured against
 * winston 3.19, attaching one leaves every configured transport still receiving every record.
 *
 * ## The `format.errors` caveat
 *
 * `data` fires *after* the logger's format runs, and `format.errors({ stack: true })` replaces the
 * `Error` with a plain object carrying `message` and a `stack` string. Measured on winston 3.19,
 * `logger.error(new Error('x'))` under that format arrives with own keys `['level','message','stack']`
 * and the error object gone — unrecoverable, so that one combination is not captured and warns once.
 *
 * Both meta forms survive it and are the ones to prefer:
 *
 * ```ts
 * logger.error('charging the customer failed', err);   // -> splat
 * logger.error('charging the customer failed', { err }); // -> info.err
 * ```
 */
export function winstonErrorListener(options: WinstonOptions = {}) {
  const levels = options.levels ?? DEFAULT_LEVELS;

  return function crashHealWinstonError(info: WinstonInfo): void {
    try {
      if (!info || typeof info !== 'object') return;

      const level = typeof info.level === 'string' ? info.level : undefined;
      if (level === undefined || !levels.includes(level)) return;

      const splat = (info as Record<symbol, unknown>)[SPLAT];
      // `info` leads: without format.errors, `logger.error(err)` delivers the Error *as* the record.
      const error = findError([info, ...(Array.isArray(splat) ? splat : [])]);

      if (!error) {
        // A stack with no Error is the format.errors case above — worth saying once. Anything else
        // is an ordinary message logged at error level, which is not a defect and not our business.
        if (typeof info.stack === 'string') warnMissingError('winston');
        return;
      }

      captureError(
        error,
        safely(() => logContext({ level, message: info.message, logger: 'winston' })),
      );
    } catch {
      // An error reporter that breaks logging has made the outage harder to diagnose, not easier.
    }
  };
}

/**
 * Structural, not `winston.Logform.TransformableInfo` — importing the type would make winston a real
 * dependency of a package that must load whatever the application happens to use.
 */
interface WinstonInfo {
  level?: unknown;
  message?: unknown;
  stack?: unknown;
  [key: string]: unknown;
}
