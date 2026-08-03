import { findSourceMap } from 'node:module';
import { fileURLToPath } from 'node:url';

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

    let originalFile = entry.originalSource;
    if (originalFile.startsWith('file://')) {
      originalFile = fileURLToPath(originalFile);
    }
    return {
      file: originalFile,
      line: entry.originalLine + 1,
      column: (entry.originalColumn ?? 0) + 1,
    };
  } catch {
    // A malformed or unreadable map must degrade to the compiled position, never throw.
    return null;
  }
}

export interface FrameOptions {
  applicationRoots: string[];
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

/** Converts one CallSite, preferring source-mapped coordinates when a map is present. */
export function toFrame(site: CallSite, options: FrameOptions): Frame {
  const native = site.isNative();
  const rawFile = site.getFileName() ?? null;
  const rawLine = site.getLineNumber();
  const rawColumn = site.getColumnNumber();

  let file = rawFile;
  let line = rawLine;
  let column = rawColumn;
  let sourceMapped = false;

  if (rawFile && rawLine !== null && rawColumn !== null && !native) {
    const original = resolveOriginal(rawFile, rawLine, rawColumn);
    if (original) {
      file = original.file;
      line = original.line;
      column = original.column;
      sourceMapped = true;
    }
  }

  return {
    declaringClass: site.getTypeName(),
    method: site.getFunctionName() ?? site.getMethodName(),
    file,
    line,
    column,
    applicationCode: isApplicationCode(file, native, options.applicationRoots),
    native,
    sourceMapped,
  };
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
  return sites.map((site) => toFrame(site, options));
}
