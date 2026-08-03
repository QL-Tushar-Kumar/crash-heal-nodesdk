import { readFileSync } from 'node:fs';

import type { CodeFrame, PackageRef } from './types';

const CONTEXT_LINES = 3;

/**
 * Caches keyed by absolute path. Errors repeat — often thousands of times in a crash loop — and
 * hitting the filesystem on each one would make this library a performance problem in exactly the
 * situation where it must not be. `null` is cached too, so unreadable paths are tried once.
 */
const fileCache = new Map<string, string[] | null>();
const packageCache = new Map<string, PackageRef | null>();

/** Splits and caches, tolerating both line endings. */
function linesOf(text: string): string[] {
  return text.split(/\r?\n/);
}

function readLines(file: string): string[] | null {
  const cached = fileCache.get(file);
  if (cached !== undefined) return cached;

  let lines: string[] | null = null;
  try {
    lines = linesOf(readFileSync(file, 'utf8'));
  } catch {
    lines = null; // deleted, bundled away, or never shipped
  }
  fileCache.set(file, lines);
  return lines;
}

/**
 * Builds a code frame around `line`.
 *
 * `embedded` is the original source text lifted from the source map's `sourcesContent`, and it is
 * the path that actually works in production: a container that ships only `dist/` has no `.ts`
 * files on disk, so reading the filesystem would fail for exactly the TypeScript services that
 * need source mapping most. Requires `tsc --inlineSources` (or the bundler equivalent); without it
 * this falls back to the filesystem and then to nothing.
 */
export function codeFrameFor(file: string, line: number, embedded?: string): CodeFrame | null {
  const lines = embedded !== undefined ? linesOf(embedded) : readLines(file);
  if (!lines || line < 1 || line > lines.length) return null;

  const start = Math.max(1, line - CONTEXT_LINES);
  const end = Math.min(lines.length, line + CONTEXT_LINES);

  return {
    start,
    lines: lines.slice(start - 1, end),
    target: line,
  };
}

/**
 * Identifies which dependency a frame belongs to.
 *
 * The last `node_modules` segment wins, because nested installs put the real owner last:
 * `/app/node_modules/a/node_modules/b/index.js` is `b`, not `a`.
 */
export function packageFor(file: string): PackageRef | null {
  const cached = packageCache.get(file);
  if (cached !== undefined) return cached;

  const marker = '/node_modules/';
  const index = file.lastIndexOf(marker);
  if (index === -1) {
    packageCache.set(file, null);
    return null;
  }

  const rest = file.slice(index + marker.length);
  const segments = rest.split('/');
  const name = segments[0]?.startsWith('@') ? `${segments[0]}/${segments[1]}` : segments[0];
  if (!name) {
    packageCache.set(file, null);
    return null;
  }

  const root = file.slice(0, index + marker.length) + name;
  let version: string | null = null;
  try {
    const manifest = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as { version?: string };
    version = typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    version = null;
  }

  const ref: PackageRef = { name, version };
  packageCache.set(file, ref);
  return ref;
}

/** Tests only. */
export function clearSourceCaches(): void {
  fileCache.clear();
  packageCache.clear();
}
