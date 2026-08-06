import { rootCause } from './chain';
import { significantFrames } from './fingerprint';
import type { CapturedError } from './types';

/**
 * Ships payloads to the webhook over plain HTTP JSON.
 *
 * No dependencies by design. This library is preloaded into every service in the fleet, so every
 * dependency it carries becomes a dependency of everything — and a transitive CVE in a telemetry
 * client is a bad way to find that out. Node's built-in fetch covers it.
 */
export interface Transport {
  /**
   * Never rejects. Resolves true when the payload was accepted, false otherwise.
   *
   * Live capture ignores the result — there is nothing useful to do about a failed send while the
   * process is running. The crash spool depends on it: it deletes a report only once delivery is
   * confirmed, and a transport that cannot say "no" leaves it deleting undelivered crashes.
   */
  send(error: CapturedError): Promise<boolean>;
}

export interface HttpTransportOptions {
  webhookUrl: string;
  /** `X-Api-Key` header, typically `<projectId>.<secret>`. Omitted from the request when unset. */
  apiKey?: string;
  serviceName?: string;
  serviceVersion?: string;
  /**
   * Git SHA of the running build. Together with `repository` and `branch` this is everything a
   * fixer agent needs to check out exactly the code that failed and cut a fix branch from it.
   *
   * The SHA matters more than the branch: by the time an agent acts, the branch head has usually
   * moved, and branching from the head means fixing code that is not what crashed.
   */
  commit?: string;
  /** Branch the build came from — the base a fix branch and its PR should target. */
  branch?: string;
  repository?: string;
  /** Falls back to parsing `repository` when unset — see `parseGitHubRepo` below. */
  repoName?: string;
  repoOwner?: string;
  environment?: string;
  instance?: string;
  timeoutMs?: number;
}

/**
 * Parses `owner/name` out of a GitHub URL, so a service that already sets `repository` needs no
 * separate configuration. Handles the `https://github.com/…` and `git@github.com:…` forms.
 * Anything else — GitLab, Bitbucket, a self-hosted remote — is not recognised, and the caller has
 * to set `repoName`/`repoOwner` explicitly.
 */
function parseGitHubRepo(url: string | undefined): { owner: string; name: string } | null {
  if (!url) return null;
  const match = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  return match ? { owner: match[1], name: match[2] } : null;
}

const FALLBACK_FRAME = { fileName: 'unknown', lineNumber: 0 };

/**
 * Flattens the cause chain into the single readable trace some receivers' `rawTrace`-shaped fields
 * expect, outermost first with `Caused by:` for each link beneath it — the same convention
 * `printStackTrace()` uses, so it reads the way anyone looking at a real stack trace expects.
 */
function renderRawTrace(chain: CapturedError['chain']): string | undefined {
  if (chain.length === 0) return undefined;
  return chain
    .map((link, i) => {
      const header = `${i > 0 ? 'Caused by: ' : ''}${link.type}: ${link.message}`;
      const lines = link.frames.map(
        (frame) => `    at ${frame.method ?? '<anonymous>'} (${frame.file ?? '?'}:${frame.line ?? '?'})`,
      );
      return [header, ...lines].join('\n');
    })
    .join('\n');
}

export class HttpTransport implements Transport {
  private readonly webhookUrl: string;
  private readonly apiKey?: string;
  private readonly service: Record<string, string | undefined>;
  private readonly commit?: string;
  private readonly branch?: string;
  private readonly repoName?: string;
  private readonly repoOwner?: string;
  private readonly timeoutMs: number;

  constructor(options: HttpTransportOptions) {
    this.webhookUrl = options.webhookUrl;
    this.apiKey = options.apiKey;
    this.commit = options.commit;
    this.branch = options.branch;
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.service = {
      name: options.serviceName,
      version: options.serviceVersion,
      commit: options.commit,
      branch: options.branch,
      repository: options.repository,
      environment: options.environment,
      instance: options.instance ?? process.env.HOSTNAME,
    };

    const parsed = parseGitHubRepo(options.repository);
    this.repoName = options.repoName ?? parsed?.name;
    this.repoOwner = options.repoOwner ?? parsed?.owner;
  }

  /**
   * Never rejects; reports the outcome instead.
   *
   * Telemetry that can break the application it observes is worse than no telemetry. A receiver
   * outage, a DNS failure or a hung socket has to be invisible to the caller, so every failure
   * path here ends in a stderr line and a `false`.
   */
  async send(error: CapturedError): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // Hoisted out of `error` rather than left nested inside it. A receiver that wants nothing from
    // this but deduplication should be able to read one top-level field and upsert on it, without
    // parsing a cause chain it has no interest in.
    const { fingerprint, fingerprintInputs, dedup, ...captured } = error;

    // The root-cause exception, flattened — some receivers' ingest APIs have one slot for one
    // exception rather than a chain. The full chain still travels as `error` and as `rawTrace`.
    const root = rootCause(error.chain);
    const frames = significantFrames(error.chain)
      .filter((frame) => frame.file)
      .map((frame) => ({
        fileName: frame.file as string,
        lineNumber: frame.line ?? 0,
        functionName: frame.method ?? undefined,
      }));

    try {
      const response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-crash-heal-service': this.service.name ?? '',
          'x-crash-heal-service-version': this.service.version ?? '',
          // Also a header, so a receiver can route or drop on the key without reading the body.
          ...(fingerprint ? { 'x-crash-heal-fingerprint': fingerprint } : {}),
          ...(this.apiKey ? { 'X-Api-Key': this.apiKey } : {}),
        },
        body: JSON.stringify({
          // What a receiver's ingest API is likely to require: one exception, flattened, plus the
          // repo/commit/branch a fix branch gets cut from.
          repoName: this.repoName,
          repoOwner: this.repoOwner,
          errorMessage: root?.message || '(no message)',
          exceptionType: root?.type,
          stackTrace: frames.length > 0 ? frames : [FALLBACK_FRAME],
          rawTrace: renderRawTrace(error.chain),
          occurredAt: error.timestamp,
          commitHash: this.commit,
          branchName: this.branch,

          // Everything this library already knew before any particular ingest API existed. Kept
          // rather than dropped: a receiver that ignores unknown fields loses nothing, and this is
          // the only place the fingerprint, the in-process dedup counts, and the full cause chain
          // (with properties, code frames and package attribution on every frame) are recorded.
          service: this.service,
          runtime: {
            language: 'nodejs',
            version: process.version,
            pid: process.pid,
          },
          fingerprint,
          fingerprintInputs,
          dedup,
          error: captured,
        }),
        signal: controller.signal,
      });

      // fetch resolves on 4xx and 5xx — it only rejects on network-level failure. Without this
      // check a rejected or misrouted webhook is indistinguishable from a delivered one, which is
      // precisely the failure an error reporter must not have.
      if (!response.ok) {
        process.stderr.write(`[crash-heal] webhook returned ${response.status} ${response.statusText}\n`);
        return false;
      }
      if (process.env.CRASH_HEAL_DEBUG === 'true') {
        process.stderr.write(`[crash-heal] delivered ${response.status} to ${this.webhookUrl}\n`);
      }
      return true;
    } catch (sendError) {
      process.stderr.write(`[crash-heal] delivery failed: ${(sendError as Error).message}\n`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
