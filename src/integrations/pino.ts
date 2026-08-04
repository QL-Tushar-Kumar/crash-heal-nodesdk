import { captureError } from '../index';
import { safely } from './http';
import { findError, logContext } from './logger';

/** pino's default numeric scale: 50 is `error`, 60 is `fatal`. */
const DEFAULT_MINIMUM_LEVEL = 50;

export interface PinoOptions {
  /**
   * Numeric level at and above which errors are captured. Defaults to 50 (`error`). Numeric rather
   * than a name because that is what pino hands the hook, and a custom scale can redefine the names
   * but not the ordering.
   */
  minimumLevel?: number;
}

/**
 * pino `logMethod` hook.
 *
 * ```ts
 * const logger = pino({ hooks: { logMethod: pinoLogMethod() } });
 * ```
 *
 * The hook rather than a destination stream, because a stream receives serialised JSON — by then the
 * `Error` has become `{ type, message, stack }` text and the cause chain, which is what sentinel
 * fingerprints on, is gone. The hook sees the arguments as written.
 *
 * This is the one integration that sits *in front of* the call it observes, so the contract is
 * strict: `method.apply` runs unconditionally, outside the guarded block. Capture cannot stop a log
 * line from being written, whatever goes wrong inside it.
 *
 * Child loggers inherit hooks, so one registration at the root covers `logger.child({ … })` too —
 * verified against pino 10.3.
 */
export function pinoLogMethod(options: PinoOptions = {}) {
  const minimumLevel = options.minimumLevel ?? DEFAULT_MINIMUM_LEVEL;

  return function sentinelLogMethod(
    this: PinoLogger,
    args: unknown[],
    method: (...args: unknown[]) => void,
    level: number,
  ): void {
    try {
      if (level >= minimumLevel) {
        const [first, second] = args;
        const error = findError([first]);

        if (error) {
          captureError(
            error,
            safely(() =>
              logContext({
                level: this?.levels?.labels?.[level] ?? String(level),
                // `logger.error(err, 'context')` and `logger.error({ err }, 'context')` both put the
                // message second; `logger.error(err)` has none, and the error's own is used instead.
                message: typeof second === 'string' ? second : undefined,
                logger: 'pino',
              }),
            ),
          );
        }
      }
    } catch {
      // Fall through to the log call regardless.
    }

    return method.apply(this, args);
  };
}

/** Structural: only the level labels are read, and only to name the level in context. */
interface PinoLogger {
  levels?: { labels?: Record<number, string> };
}
