import { findSourceMap } from 'node:module';
import { fileURLToPath } from 'node:url';

import { codeFrameFor, packageFor } from './source';
import type { Frame } from './types';

/**
 * Structural type for V8's CallSite. Declared locally rather than imported from @types/node so a
 * types upgrade cannot break the build over a shape we only read from.
 * @see https://v8.dev/docs/stack-trace-api
 */
interface CallSite {
  getTypeName(): string | null;
  getFunctionName(): string | null;
  getMethodName(): string | null;
  getFileName(): string | null;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
  isNative(): boolean;
  /**
   * Optional because it is a V8 extension rather than part of the informal CallSite contract every
   * embedding implements. Node has had it since 12, well below this package's floor of 20, but a
   * missing implementation must degrade to "not async" rather than throw.
   */
  isAsync?(): boolean;
  toString(): string;
}

type PrepareStackTrace = (error: Error, structuredStackTrace: CallSite[]) => unknown;

/**
 * CallSites live here rather than on the Error, so we neither mutate user objects nor keep them
 * alive. Entries vanish with the Error itself.
 */
const callSites = new WeakMap<Error, CallSite[]>();

let installed = false;

/**
 * Takes over Error.prepareStackTrace *cooperatively*.
 *
 * This is the one genuinely dangerous thing this library does. `Error.prepareStackTrace` is a
 * single global slot, and Sentry, Datadog and source-map-support all want it too — whoever assigns
 * last wins and everyone else goes silent. So instead of owning it, we stash the CallSites and hand
 * straight off to whatever was already there, leaving `err.stack` byte-identical to what the
 * process would otherwise have produced.
 *
 * The remaining hazard is one-directional: a library that installs *after* us and does not
 * delegate will cut us out. Load this first (see register.ts) and that cannot happen.
 */
export function installStackTraceHook(stackTraceLimit?: number): void {
  if (installed) return;
  installed = true;

  if (typeof stackTraceLimit === 'number') {
    Error.stackTraceLimit = stackTraceLimit;
  }

  const previous = Error.prepareStackTrace as PrepareStackTrace | undefined;

  Error.prepareStackTrace = (error: Error, structured: CallSite[]) => {
    try {
      callSites.set(error, structured);
    } catch {
      // Frozen or exotic error object — capture degrades to string parsing, ingest continues.
    }
    return previous ? previous(error, structured) : formatDefault(error, structured);
  };
}

/** Restores the previous formatter. Exists for tests; there is no reason to call it in an app. */
export function uninstallStackTraceHook(): void {
  installed = false;
}

/**
 * V8's own default rendering, which we have to reproduce because assigning prepareStackTrace
 * replaces it. Getting this wrong would silently corrupt every stack trace in the process.
 */
function formatDefault(error: Error, structured: CallSite[]): string {
  const name = error.name || 'Error';
  const header = error.message ? `${name}: ${error.message}` : name;
  const lines = structured.map((site) => `    at ${site.toString()}`);
  return [header, ...lines].join('\n');
}

/**
 * Reads the CallSites for an error.
 *
 * `prepareStackTrace` is lazy — V8 does not call it until `.stack` is read — so touching the
 * property is what populates the cache. Returns null when the hook was not installed in time.
 */
export function callSitesFor(error: Error): CallSite[] | null {
  void error.stack;
  return callSites.get(error) ?? null;
}

interface ResolvedPosition {
  file: string;
  line: number;
  column: number;
  /** Original source text from the map's `sourcesContent`, when the build embedded it. */
  embedded?: string;
}

/**
 * Maps a compiled position back to source.
 *
 * Requires `--enable-source-maps`; without it Node never loads the maps and findSourceMap returns
 * undefined. Verified on Node 24: the flag does *not* suppress a custom prepareStackTrace (an old
 * limitation, since fixed), so structured frames and source-mapped positions are simultaneously
 * available. This matters more than it looks — a fixer agent that clones the repo cannot act on
 * `dist/order-service.js:88`; it needs `src/order-service.ts:52`.
 */
function resolveOriginal(file: string, line: number, column: number): ResolvedPosition | null {
  try {
    const map = findSourceMap(file);
    if (!map) return null;

    // findEntry is 0-based on both sides; CallSite is 1-based. It returns a bare {} when the
    // position falls outside every mapping, so the property check is the real guard.
    const entry = map.findEntry(line - 1, column - 1);
    if (!entry || !('originalSource' in entry) || entry.originalSource === undefined
        || entry.originalLine === undefined) {
      return null;
    }

    // sourcesContent is parallel to sources, so the original path is the lookup key. Present only
    // when the build embedded sources (tsc --inlineSources); absent is normal, not an error.
    let embedded: string | undefined;
    const payload = map.payload as { sources?: string[]; sourcesContent?: (string | null)[] };
    if (payload?.sources && payload.sourcesContent) {
      const index = payload.sources.indexOf(entry.originalSource);
      if (index !== -1) {
        embedded = payload.sourcesContent[index] ?? undefined;
      }
    }

    let originalFile = entry.originalSource;
    if (originalFile.startsWith('file://')) {
      originalFile = fileURLToPath(originalFile);
    }
    return {
      file: originalFile,
      line: entry.originalLine + 1,
      column: (entry.originalColumn ?? 0) + 1,
      embedded,
    };
  } catch {
    // A malformed or unreadable map must degrade to the compiled position, never throw.
    return null;
  }
}

export interface FrameOptions {
  applicationRoots: string[];
  /** Code frames carry source text off the machine; opt out where that is not acceptable. */
  includeCodeFrames?: boolean;
}

/**
 * Is this the user's own code?
 *
 * Node makes this markedly more reliable than the JVM. Sentinel-jvm needs a hand-maintained list of
 * package prefixes, and getting it wrong silently wrecks fingerprint quality. Here the runtime
 * hands us absolute paths: dependencies live under node_modules and builtins are `node:`-prefixed,
 * so the distinction is structural rather than configured.
 */
function isApplicationCode(file: string | null, native: boolean, roots: string[]): boolean {
  if (native || !file) return false;
  if (file.startsWith('node:') || file.startsWith('internal/')) return false;
  if (file.includes('node_modules')) return false;
  if (roots.length === 0) return true;
  return roots.some((root) => file.startsWith(root));
}

/**
 * Normalises what V8 reports as a frame's file.
 *
 * Under CommonJS this is a filesystem path; under ESM it is a `file://` URL. Everything downstream
 * — the application-code test, the code-frame read, the package lookup — compares or opens paths,
 * so an unconverted URL silently fails every one of them. The symptom is specific and easy to
 * misread: an ESM service reports frames, but not one of them is marked `applicationCode`, so there
 * is no throw site and no code frame, and sentinel treats the error as unusable for remediation.
 */
function normalizeFile(file: string | null | undefined): string | null {
  if (!file) return null;
  if (!file.startsWith('file://')) return file; // plain path, or a `node:` builtin
  try {
    return fileURLToPath(file);
  } catch {
    return file;
  }
}

/** Converts one CallSite, preferring source-mapped coordinates when a map is present. */
export function toFrame(site: CallSite, options: FrameOptions): Frame {
  const native = site.isNative();
  const rawFile = normalizeFile(site.getFileName());
  const rawLine = site.getLineNumber();
  const rawColumn = site.getColumnNumber();

  let file = rawFile;
  let line = rawLine;
  let column = rawColumn;
  let sourceMapped = false;
  let embedded: string | undefined;

  if (rawFile && rawLine !== null && rawColumn !== null && !native) {
    const original = resolveOriginal(rawFile, rawLine, rawColumn);
    if (original) {
      file = original.file;
      line = original.line;
      column = original.column;
      sourceMapped = true;
      embedded = original.embedded;
    }
  }

  const applicationCode = isApplicationCode(file, native, options.applicationRoots);

  // Code frames are read before the path is made relative, because reading needs the real location.
  const absoluteFile = file;

  // Source is attached for application frames only. Dependency internals are noise the agent
  // cannot act on anyway, and reading them would multiply the payload for no benefit.
  const codeFrame =
    applicationCode && absoluteFile && line !== null && options.includeCodeFrames !== false
      ? codeFrameFor(absoluteFile, line, embedded)
      : null;

  return {
    declaringClass: site.getTypeName(),
    method: site.getFunctionName() ?? site.getMethodName(),
    file: relativize(file, applicationCode, options.applicationRoots),
    line,
    column,
    applicationCode,
    native,
    sourceMapped,
    async: typeof site.isAsync === 'function' ? site.isAsync() : false,
    codeFrame,
    package: !applicationCode && rawFile ? packageFor(rawFile) : null,
  };
}

/**
 * Reports application files relative to their root: `/app/src/config.ts` becomes `src/config.ts`.
 *
 * <p>Two reasons, and both matter.
 *
 * The path is a fingerprint input. An absolute path bakes the deployment directory into the hash,
 * so the same defect fingerprints differently between a container at `/app`, a developer's
 * checkout, and any environment that mounts the code elsewhere — quietly splitting one defect into
 * several claims and defeating the deduplication this exists to provide.
 *
 * It is also what the consumer needs. A fixer agent clones the repository and has to open a file;
 * `src/config.ts` maps onto that checkout directly, while `/app/src/config.ts` does not exist there
 * at all.
 *
 * Dependency and builtin frames are left alone — `node:fs` and a node_modules path are already
 * environment-independent, and a relative path would only obscure where they came from.
 */
function relativize(file: string | null, applicationCode: boolean, roots: string[]): string | null {
  if (!file || !applicationCode) return file;

  for (const root of roots) {
    const prefix = root.endsWith('/') ? root : `${root}/`;
    if (file.startsWith(prefix)) {
      return file.slice(prefix.length);
    }
  }
  return file;
}

/**
 * Structured frames for an error, or [] when the hook was not installed before it was constructed.
 *
 * Returning [] rather than falling back to regex is deliberate: sentinel already treats a
 * frameless error as unusable for remediation and reports it, which is a far better outcome than
 * silently shipping frames of unknown provenance.
 */
export function framesFor(error: Error, options: FrameOptions): Frame[] {
  const sites = callSitesFor(error);
  if (!sites) return [];
  return trim(sites.map((site) => toFrame(site, options)));
}

/** Above this the tail is module-loader plumbing in every real stack seen so far. */
const MAX_FRAMES = 30;

/**
 * Drops the frames nobody can act on.
 *
 * A raw capture of a trivial two-link error measured 18KB, almost all of it
 * `node:internal/modules/cjs/loader` repeated a dozen times — the CommonJS loader unwinding, which
 * is identical for every error ever thrown and tells a fixer agent nothing. That cost is paid on
 * every occurrence, and it buries the two frames that matter.
 *
 * `node:internal/` is the plumbing and goes. Other builtins stay: `node:fs` at the top of an ENOENT
 * names the operation that failed, which is real signal. node_modules frames stay too — they carry
 * the package attribution.
 */
function trim(frames: Frame[]): Frame[] {
  const kept = frames.filter((frame) => !frame.file?.startsWith('node:internal/'));

  // Never return a frameless error just because the trim was aggressive: sentinel treats that as
  // unusable for remediation, which would be a worse outcome than a noisy payload.
  const result = kept.length > 0 ? kept : frames;
  return result.slice(0, MAX_FRAMES);
}
