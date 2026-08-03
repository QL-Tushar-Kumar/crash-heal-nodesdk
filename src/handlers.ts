import type { CapturedError } from './types';

export type CaptureFn = (thrown: unknown, mechanism: string) => CapturedError;
export type SpoolFn = (error: CapturedError) => void;

/**
 * Catches the errors nobody logged, without changing what the process does about them.
 *
 * This closes sentinel's documented JVM blind spot — "anything never logged with a throwable is
 * invisible" — and it matters far more here than it did on the JVM. An unhandled promise rejection
 * is the characteristic Node production failure: a missing `await`, a `.then()` without a
 * `.catch()`, a fire-and-forget handler. None of it reaches a logger, so no log-bridge
 * architecture can ever see it.
 */
export interface HandlerOptions {
  capture: CaptureFn;
  /** Must be synchronous — see spool.ts for why nothing else survives. */
  spool: SpoolFn;
}

let installed = false;

/**
 * Uses `uncaughtExceptionMonitor` rather than `uncaughtException`, and that choice is the whole
 * design.
 *
 * Registering an ordinary `uncaughtException` or `unhandledRejection` listener *suppresses Node's
 * default crash*, which makes the reporter responsible for reproducing it — printing the stack and
 * exiting 1. That reproduction is wrong in any context where exiting is not the default: inside a
 * worker thread an uncaught error is supposed to surface on the parent's `error` event, and calling
 * `process.exit` instead silently swallows it. Measured: the parent saw nothing.
 *
 * The monitor variant observes and returns, leaving Node's own handling completely untouched — same
 * output, same exit code, correct behaviour in workers. It also reports unhandled rejections
 * through the same callback, with `origin` naming which happened, so there is one path instead of
 * two.
 *
 * The cost is that the process dies immediately afterwards, so delivery has to be synchronous.
 * That is what the spool is for.
 */
export function installHandlers(options: HandlerOptions): void {
  if (installed) return;
  installed = true;

  process.on('uncaughtExceptionMonitor', (error: Error, origin: string) => {
    try {
      options.spool(options.capture(error, origin));
    } catch {
      // A failure in the reporter must never add a second failure to a process already crashing.
    }
  });
}

/** Tests only. */
export function resetHandlers(): void {
  installed = false;
}
