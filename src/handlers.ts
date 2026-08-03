import type { CapturedError } from './types';

export type CaptureFn = (thrown: unknown, mechanism: string) => CapturedError;
export type FlushFn = (error: CapturedError) => Promise<void>;

/**
 * Catches the errors nobody logged.
 *
 * This closes sentinel-jvm's documented blind spot — "anything never logged with a throwable is
 * invisible" — and it matters far more here than it did on the JVM. An unhandled promise rejection
 * is the characteristic Node production failure: a missing `await`, a `.then()` without a
 * `.catch()`, a fire-and-forget handler. None of it reaches a logger, so no log-bridge
 * architecture can ever see it. Being in-process is the only vantage point that can.
 */
export interface HandlerOptions {
  capture: CaptureFn;
  flush: FlushFn;
  /** Milliseconds to spend delivering before letting a dying process die. */
  flushTimeoutMs?: number;
}

let installed = false;

export function installHandlers(options: HandlerOptions): void {
  if (installed) return;
  installed = true;

  const flushTimeoutMs = options.flushTimeoutMs ?? 2000;

  // Whether the application already handles these decides whether we are allowed to exit.
  //
  // Registering a listener on either event *suppresses Node's default crash*. That would silently
  // convert a fatal error into a limping process — a far worse bug than anything this library is
  // meant to catch — so when we are the only listener we reproduce the default ourselves.
  const hadUncaughtListener = process.listenerCount('uncaughtException') > 0;
  const hadRejectionListener = process.listenerCount('unhandledRejection') > 0;

  process.on('uncaughtException', (error: Error) => {
    void finish(error, 'uncaughtException', !hadUncaughtListener);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    void finish(reason, 'unhandledRejection', !hadRejectionListener);
  });

  async function finish(thrown: unknown, mechanism: string, weOwnTheExit: boolean): Promise<void> {
    try {
      const captured = options.capture(thrown, mechanism);
      await withTimeout(options.flush(captured), flushTimeoutMs);
    } catch {
      // Capture must not be the reason a crash report is lost.
    }

    if (!weOwnTheExit) {
      return; // the application installed its own handler; its semantics win
    }

    // Reproduce what Node would have printed and the code it would have exited with.
    const rendered = thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown);
    process.stderr.write(`${rendered}\n`);
    process.exit(1);
  }
}

/** Resolves either way; a slow sink must not extend the life of a crashing process. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

/** Tests only. */
export function resetHandlers(): void {
  installed = false;
}
