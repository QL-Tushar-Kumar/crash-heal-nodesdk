import { createHash } from 'node:crypto';

import type { ExceptionInfo, Frame } from './types';

/**
 * Computes the grouping key: `hash(rootCauseType, normalizedMessage, top-N app frames)`.
 *
 * This is a deliberate port of the Java `dev.tushar.sentinel.fingerprint` package (in the retired
 * server repo), kept byte-identical rather than merely equivalent and verified against a running
 * instance. It only matters if a JVM service ever reports into the same fleet again — but if one
 * does and the two have drifted, one defect silently becomes two claims. Any change here is a
 * change there.
 *
 * The one known divergence: that implementation redacts before it normalises, so a message carrying
 * a detected secret hashes as `****` there and verbatim here. Nothing in this library redacts yet.
 */

const TOP_FRAMES = 5;
const SEPARATOR = '|';

const UUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const EMAIL = /\b[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}\b/g;
const URL = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/g;
const IP = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const HEX = /\b(?:0x)?[0-9a-fA-F]{8,}\b/g;
const QUOTED_DOUBLE = /"[^"]*"/g;
const QUOTED_SINGLE = /'[^']*'/g;
const NUMBER = /\b\d+(?:\.\d+)?\b/g;
const WHITESPACE = /\s+/g;

/**
 * Java's helpful NPEs (JEP 358) read `Cannot invoke "Order.getTenant()" because "order" is null` —
 * the quoted parts are code identifiers, not data, so stripping them would merge two genuinely
 * different defects on one line into one fingerprint.
 *
 * V8 phrases its own version differently (`Cannot read properties of undefined (reading 'total')`)
 * and so does *not* match, meaning `'total'` is quote-stripped and two different missing properties
 * on the same line group together. Left alone on purpose: teaching this rule V8's phrasing would
 * make the two implementations disagree, and the merge only bites when both accesses share a line.
 */
const HELPFUL_NPE =
  /^Cannot (invoke|read field|assign field|store to|load from|read the array length|throw exception)\b.*$/;

/**
 * Strips the varying parts out of a message so that one defect produces one fingerprint.
 *
 * Rule order matters — UUIDs and hex blobs are replaced before the bare-number rule can chew them
 * into pieces.
 */
export function normalizeMessage(message: string | null | undefined): string {
  if (message == null || message.trim() === '') {
    return '';
  }
  let out = message;
  out = out.replace(URL, '<URL>');
  out = out.replace(EMAIL, '<EMAIL>');
  out = out.replace(UUID, '<UUID>');
  out = out.replace(IP, '<IP>');
  out = out.replace(HEX, '<HEX>');
  if (!HELPFUL_NPE.test(out)) {
    out = out.replace(QUOTED_DOUBLE, '<STR>');
    out = out.replace(QUOTED_SINGLE, '<STR>');
  }
  out = out.replace(NUMBER, '<NUM>');
  out = out.replace(WHITESPACE, ' ');
  return out.trim();
}

export interface Fingerprint {
  /** 16 hex chars — the first 8 bytes of the SHA-256. The claim key. */
  hash: string;
  rootCauseType: string;
  normalizedMessage: string;
  /** The frame signatures that went into the hash, in order. */
  topFrames: string[];
  stackTraceOmitted: boolean;
  noApplicationFrames: boolean;
}

/**
 * Fingerprint input form for one frame.
 *
 * Falls back to the file when there is no declaring class. In JavaScript most frames are plain
 * functions with no receiver, so `declaringClass` is usually null; without the fallback every such
 * frame would sign as `null#name:12` and two different files holding a same-named function on the
 * same line would silently merge into one claim.
 */
function signature(frame: Frame): string {
  const identity =
    frame.declaringClass != null && frame.declaringClass.trim() !== ''
      ? frame.declaringClass
      : frame.file;
  // The Java implementation maps an absent line to -1 at ingest; match it so signatures agree.
  return `${identity}#${frame.method}:${frame.line ?? -1}`;
}

/**
 * The frames worth reporting on: the deepest link that contains application code, otherwise the
 * deepest that has any frames at all.
 *
 * Walks outward from the root cause because a root cause frequently has no frames of its own — its
 * frames are shared with the enclosing exception. Those are precisely the frames still wanted: they
 * are the call path that produced the failure.
 */
export function significantFrames(chain: ExceptionInfo[]): Frame[] {
  let deepestWithAnyFrames: Frame[] = [];

  for (let i = chain.length - 1; i >= 0; i--) {
    const link = chain[i];
    // Suppressed links (AggregateError members) carry frames describing a side channel, not the
    // failure being reported. Filtered here rather than by callers so the reported line can never
    // disagree with the root cause.
    if (link.suppressed || link.frames.length === 0) {
      continue;
    }
    if (link.frames.some((frame) => frame.applicationCode)) {
      return link.frames;
    }
    if (deepestWithAnyFrames.length === 0) {
      deepestWithAnyFrames = link.frames;
    }
  }
  return deepestWithAnyFrames;
}

export function fingerprint(chain: ExceptionInfo[], topFrameCount = TOP_FRAMES): Fingerprint {
  const unknown = (): Fingerprint => ({
    hash: hash(['unknown']),
    rootCauseType: 'unknown',
    normalizedMessage: '',
    topFrames: [],
    stackTraceOmitted: true,
    noApplicationFrames: true,
  });

  if (chain == null || chain.length === 0) {
    return unknown();
  }

  // Causes only. A suppressed link is not the root cause.
  const causes = chain.filter((link) => !link.suppressed);
  if (causes.length === 0) {
    return unknown();
  }

  const root = causes[causes.length - 1];
  const normalizedMessage = normalizeMessage(root.message);
  const frames = significantFrames(causes);

  // Vendor frames are excluded: an Express or pg upgrade shifts their line numbers and would
  // otherwise re-fingerprint every defect in the codebase as new.
  const applicationFrames = frames.filter((frame) => frame.applicationCode);

  const stackTraceOmitted = causes.every((link) => link.frames.length === 0);
  const noApplicationFrames = applicationFrames.length === 0;

  // With no application frames, group on vendor frames rather than collapsing every such error
  // into one meaningless bucket. Flagged so the caller can see why.
  const selected = noApplicationFrames ? frames : applicationFrames;

  // Frames V8 recovered by linking across an `await` are dropped before hashing. They exist or not
  // according to how the *caller* was written — `return await f()` gives V8 an await point to link
  // and the caller frames appear, a bare `return f()` has none and they do not. The same defect
  // otherwise arrives with a different frame list per call style: two fingerprints, one bug.
  const synchronousOnly = selected.filter((frame) => !frame.async);
  const hashable = synchronousOnly.length === 0 ? selected : synchronousOnly;

  const topFrames = hashable.slice(0, Math.max(1, topFrameCount)).map(signature);

  return {
    hash: hash([root.type, normalizedMessage, ...topFrames]),
    rootCauseType: root.type,
    normalizedMessage,
    topFrames,
    stackTraceOmitted,
    noApplicationFrames,
  };
}

function hash(inputs: string[]): string {
  return createHash('sha256')
    .update(inputs.join(SEPARATOR), 'utf8')
    .digest('hex')
    .slice(0, 16);
}
