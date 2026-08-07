import type { DedupInfo, DedupOptions } from './dedup';

/**
 * The wire model — flat, boring JSON that assumes nothing about the receiver.
 *
 * The whole point of capturing in-process is that we send *these* instead of a formatted string. A
 * receiver never has to reverse-engineer `printStackTrace()` output the way a JVM-side parser does,
 * because the frames arrive already structured.
 */

/**
 * The source around a throw site, so the fixer agent can see the failing code as it actually ran.
 *
 * This is not merely a convenience over cloning the repo. The deployed build and the repository
 * HEAD routinely differ, and when they do the line numbers in the frame point at the wrong code —
 * silently, and in a way the agent cannot detect. The code frame pins what was really executing.
 */
export interface CodeFrame {
  /** 1-based line number of `lines[0]`. */
  start: number;
  lines: string[];
  /** 1-based line the frame points at. */
  target: number;
}

/** Which dependency a non-application frame belongs to. */
export interface PackageRef {
  name: string;
  version: string | null;
}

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
  /**
   * True when V8 recovered this frame by linking across an `await` rather than from the live stack.
   *
   * Such frames are present or absent according to how the *caller* was written, not according to
   * what failed. `return await f()` gives V8 an await point to link and the caller frames appear;
   * a bare `return f()` has none and they do not. The same defect therefore arrives with a
   * different frame list depending on call style, so these are excluded from the fingerprint —
   * see the Java-side Fingerprinter. They are kept in the report, where the extra context helps.
   */
  async: boolean;
  /** Populated for application frames only. */
  codeFrame: CodeFrame | null;
  /**
   * Populated for node_modules frames only. Whether the throw site is your code or a dependency's
   * is a fork in the fix strategy — edit a file versus pin, patch or upgrade a version.
   */
  package: PackageRef | null;
}

/** One link in a cause chain. */
export interface ExceptionInfo {
  /** Constructor name: 'TypeError', 'SequelizeConnectionError', … Java's exception class. */
  type: string;
  message: string;
  /** Node's `err.code` — ECONNREFUSED, ER_DUP_ENTRY. No Java equivalent; the classifier wants it. */
  code: string | null;
  /**
   * Every non-standard own property of the error, flattened to dotted keys.
   *
   * This is the largest single difference from the JVM. A Java exception is only
   * (type, message, cause, stack); a Node error is an ordinary object, and the whole ecosystem
   * hangs the useful detail off it — `path` on ENOENT, `address`/`port` on ECONNREFUSED,
   * `constraint`/`table` on a pg violation, `issues` on a Zod failure. Capturing it generically
   * rather than per-library means new libraries work without a code change here.
   */
  properties: Record<string, string>;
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
  /**
   * The grouping key, stamped on at delivery. Absent when dedup is disabled.
   *
   * Hoisted to the top level of the wire payload so a receiver can dedup on one column without
   * having to understand anything else in here.
   */
  fingerprint?: string;
  /** What the in-process gate saw before letting this one through. */
  dedup?: DedupInfo;
  /**
   * The strings that produced `fingerprint`, in hash order.
   *
   * Carried so a receiver can recompute or audit the key rather than trusting it. A hash computed
   * in the SDK needs an application redeploy to change; a receiver holding the inputs can regroup
   * without touching the fleet.
   */
  fingerprintInputs?: string[];
}

export interface CrashHealOptions {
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
  /**
   * Attach source text around application frames. Default true.
   *
   * Set false where source must not leave the machine — the trade is that the fixer agent then
   * has to infer the failing code from repository HEAD, which is not necessarily what was running.
   */
  includeCodeFrames?: boolean;
  /** The webhook URL to POST reports to. When unset, capture still works and onCapture still fires. */
  webhookUrl?: string;
  /** `X-Api-Key` header the receiver expects, typically `<projectId>.<secret>`. */
  apiKey?: string;
  /**
   * Which service this is. Recorded, but **not sent by the built-in transport** — the ingest API
   * has no field for it, and inventing one would be a field the receiver rejects rather than
   * ignores. Reaches a custom `Transport` unchanged.
   */
  serviceName?: string;
  serviceVersion?: string;
  /**
   * Identifies which repository this service is, for ingest APIs that key on repo rather than (or
   * in addition to) service name. Falls back to parsing `owner/name` out of `repository` when it's
   * a GitHub URL — a service that already sets `repository` needs nothing extra. Set explicitly
   * for GitLab, Bitbucket, or a self-hosted repo, which the parser cannot recognise.
   */
  repoName?: string;
  repoOwner?: string;
  /**
   * The git SHA of the running build, sent as `commitHash`. This is what makes a fix verifiable —
   * a SHA identifies exactly the code that failed, where a version like `1.0.0` may cover many
   * builds.
   */
  commit?: string;
  /**
   * The branch the running build came from — the base a fix branch should be cut from and the PR
   * targeted at. Never a fingerprint input: putting it in the hash would give every branch its own
   * claim, so the same defect on `main` and on a release branch would look like two bugs.
   */
  branch?: string;
  /**
   * The repository URL. Read to derive `repoName`/`repoOwner`; not sent as a field of its own,
   * because the ingest API has none.
   */
  repository?: string;
  /**
   * `production`, `staging`, … Recorded, but not sent by the built-in transport — same reason as
   * `serviceName`.
   */
  environment?: string;
  /**
   * Where crash reports are written so they survive the process.
   *
   * Defaults to a directory under the OS temp dir. In a container, point this at a volume that
   * outlives the container or the crash that killed it is lost on restart.
   */
  spoolDir?: string;
  /**
   * In-process deduplication. On by default; pass `false` to report every occurrence.
   *
   * Leave it on even when reporting to a server that dedups too. The two gates suppress different
   * things — this one kills repeats inside one process, a central table kills the fan-out across
   * pods — and running both is what lets the central one be a plain upsert instead of a rate
   * limiter.
   */
  dedup?: DedupOptions | false;
  /**
   * Escape hatch for tests and for callers who want to ship the payload themselves.
   *
   * Fires only for occurrences that pass the dedup gate, so a custom sink sees exactly what the
   * transport would have sent.
   */
  onCapture?: (error: CapturedError) => void;
}
