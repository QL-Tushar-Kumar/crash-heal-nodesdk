import { buildChain, rootCause } from './chain';
import { DedupStore } from './dedup';
import { fingerprint as fingerprintOf } from './fingerprint';
import { installStackTraceHook } from './frames';
import { installHandlers } from './handlers';
import { defaultSpoolDir, drain, spool } from './spool';
import { HttpTransport, type Transport } from './transport';
import type { CapturedError, CrashHealOptions } from './types';

export type { CapturedError, ExceptionInfo, Frame, CrashHealOptions } from './types';
export { buildChain, rootCause } from './chain';
export {
  DedupStore,
  type DedupDecision,
  type DedupInfo,
  type DedupOptions,
} from './dedup';
export {
  fingerprint,
  normalizeMessage,
  significantFrames,
  type Fingerprint,
} from './fingerprint';
export { framesFor, installStackTraceHook } from './frames';
export {
  expressErrorHandler,
  fastifyOnError,
  koaErrorListener,
  httpContext,
  logContext,
  pinoLogMethod,
  winstonErrorListener,
  resetLoggerWarning,
  type HttpContextInput,
  type PinoOptions,
  type WinstonOptions,
} from './integrations';

interface Runtime {
  applicationRoots: string[];
  includeCodeFrames: boolean;
  transport: Transport | null;
  dedup: DedupStore | null;
  onCapture: ((error: CapturedError) => void) | null;
}

let runtime: Runtime | null = null;

/**
 * Starts capture. Call this before anything else in the process — see `register.ts` for the
 * zero-code-change form.
 *
 * Ordering is not a style preference: `Error.prepareStackTrace` is consulted lazily, but only for
 * errors constructed after the hook is in place, and any library that installs its own hook after
 * ours without delegating will displace us.
 */
export function init(options: CrashHealOptions = {}): void {
  installStackTraceHook(options.stackTraceLimit ?? 50);
  const spoolDir = options.spoolDir ?? defaultSpoolDir();

  runtime = {
    applicationRoots: options.applicationRoots ?? [process.cwd()],
    includeCodeFrames: options.includeCodeFrames !== false,
    transport: options.webhookUrl
      ? new HttpTransport({
          webhookUrl: options.webhookUrl,
          apiKey: options.apiKey,
          serviceName: options.serviceName ?? 'unknown-service',
          serviceVersion: options.serviceVersion ?? '0.0.0',
          commit: options.commit,
          branch: options.branch,
          repository: options.repository,
          repoName: options.repoName,
          repoOwner: options.repoOwner,
          environment: options.environment,
        })
      : null,
    dedup: options.dedup === false ? null : new DedupStore(options.dedup ?? {}),
    onCapture: options.onCapture ?? null,
  };

  if (options.captureUnhandled !== false) {
    installHandlers({
      capture: (thrown, mechanism) => build(thrown, mechanism, {}),
      spool: (error) => spool(spoolDir, error),
    });
  }

  // Anything a previous run died with is still on disk. Delivering it here is the only reason a
  // fatal error ever reaches the webhook at all.
  void drain(spoolDir, (error) => deliver(error)).then((count) => {
    if (count > 0) {
      process.stderr.write(`[crash-heal] delivered ${count} crash report(s) from the previous run\n`);
    }
  });
}

/** Builds the payload without sending it. Exported for tests and for callers with their own sink. */
export function build(
  thrown: unknown,
  mechanism: string,
  context: Record<string, unknown>,
): CapturedError {
  const roots = runtime?.applicationRoots ?? [process.cwd()];
  return {
    chain: buildChain(thrown, {
      applicationRoots: roots,
      includeCodeFrames: runtime?.includeCodeFrames !== false,
    }),
    mechanism,
    timestamp: new Date().toISOString(),
    context,
  };
}

/** @returns whether the receiver accepted it — the spool needs this to know what it may delete. */
async function deliver(error: CapturedError): Promise<boolean> {
  const gated = stamp(error);
  // Suppressed by the in-process gate: this defect has already been reported and is still inside
  // its cooldown. Accepted, not failed — a drained crash report must not be spooled forever just
  // because the live process had already seen the same fingerprint.
  if (!gated) {
    return true;
  }

  runtime?.onCapture?.(gated);
  // No endpoint configured: capture still runs and onCapture has already fired, so there is nothing
  // left to retry. Reporting failure would spool forever against a sink that does not exist.
  if (!runtime?.transport) {
    return true;
  }
  return runtime.transport.send(gated);
}

/**
 * Attaches the grouping key and asks the in-process gate whether this occurrence is worth sending.
 *
 * @returns the payload to send, or null when it should be dropped.
 */
function stamp(error: CapturedError): CapturedError | null {
  if (!runtime?.dedup) {
    return error;
  }
  const key = fingerprintOf(error.chain);
  const decision = runtime.dedup.record(key.hash);
  if (!decision.report) {
    return null;
  }
  const { report, ...info } = decision;
  return {
    ...error,
    fingerprint: key.hash,
    fingerprintInputs: [key.rootCauseType, key.normalizedMessage, ...key.topFrames],
    dedup: info,
  };
}

/**
 * Reports a handled error — the `catch` block case, equivalent to `log.error("...", e)` on the JVM.
 *
 * Returns a promise for tests and for shutdown paths that need to await delivery. Ignoring it is
 * fine and is the expected usage: delivery never rejects.
 */
export function captureError(
  thrown: unknown,
  context: Record<string, unknown> = {},
): Promise<void> {
  if (!runtime) {
    // init() was never called. Silence here would be indistinguishable from "no errors happened",
    // which is the worst possible failure mode for an error reporter.
    process.stderr.write('[crash-heal] captureError called before init(); dropping\n');
    return Promise.resolve();
  }
  // The delivery result is deliberately not surfaced: a caller in a catch block has nothing useful
  // to do with it, and the spool is the only thing that acts on a failed send.
  return deliver(build(thrown, 'handled', context)).then(() => undefined);
}

/** The link that gets fingerprinted, for callers that want to inspect it. */
export function rootCauseOf(error: CapturedError) {
  return rootCause(error.chain);
}

/** Tests only. */
export function reset(): void {
  runtime = null;
}
