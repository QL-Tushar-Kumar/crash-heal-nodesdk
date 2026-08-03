/**
 * The wire model. These shapes mirror sentinel's Java records deliberately, so the server can
 * consume them without a translation layer: Frame -> dev.tushar.sentineljvm.model.Frame,
 * ExceptionInfo -> model.ExceptionInfo.
 *
 * The whole point of capturing in-process is that we send *these* instead of a formatted string.
 * Sentinel's `parse/` package exists only to reverse-engineer Java's printStackTrace() output;
 * nothing on this path needs it.
 */

export interface Frame {
  /** CallSite.getTypeName() — the receiver's constructor name. Java's declaringClass. */
  declaringClass: string | null;
  /** Function or method name, or null for anonymous frames. */
  method: string | null;
  /** Source-mapped path when a map was found, otherwise the on-disk file. */
  file: string | null;
  line: number | null;
  column: number | null;
  /** True when this frame is the user's own code — drives fingerprinting and the reported throw site. */
  applicationCode: boolean;
  native: boolean;
  /** True when the position was resolved through a source map (i.e. .ts rather than .js). */
  sourceMapped: boolean;
}

/** One link in a cause chain. */
export interface ExceptionInfo {
  /** Constructor name: 'TypeError', 'SequelizeConnectionError', … Java's exception class. */
  type: string;
  message: string;
  /** Node's `err.code` — ECONNREFUSED, ER_DUP_ENTRY. No Java equivalent; the classifier wants it. */
  code: string | null;
  frames: Frame[];
  /**
   * True for the members of an AggregateError. Mirrors Java's `suppressed` flag: these are
   * side-channel failures and must never be selected as the root cause.
   */
  suppressed: boolean;
}

export interface CapturedError {
  /** Outermost first; the last non-suppressed link is the root cause. */
  chain: ExceptionInfo[];
  /** 'handled' | 'uncaughtException' | 'unhandledRejection' */
  mechanism: string;
  timestamp: string;
  /** Arbitrary user context merged into the payload. Redacted server-side, not here. */
  context: Record<string, unknown>;
}

export interface SentinelOptions {
  /**
   * Directories that count as application code. Defaults to process.cwd().
   * Node needs no equivalent of the JVM's package-prefix list: "not node_modules, not node:"
   * is a far more reliable signal than a hand-maintained prefix set.
   */
  applicationRoots?: string[];
  /**
   * V8 keeps 10 frames by default, which an Express stack exhausts before reaching user code.
   * 50 matches what Sentry uses.
   */
  stackTraceLimit?: number;
  /** Install process-level handlers for uncaughtException / unhandledRejection. */
  captureUnhandled?: boolean;
  /** Where to POST. When unset, capture still works and onCapture still fires. */
  endpoint?: string;
  serviceName?: string;
  serviceVersion?: string;
  /** Escape hatch for tests and for callers who want to ship the payload themselves. */
  onCapture?: (error: CapturedError) => void;
}
