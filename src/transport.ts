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

/**
 * What this transport needs to fill the ingest API's fields.
 *
 * Deliberately narrower than {@link CrashHealOptions}: `serviceName`, `serviceVersion`,
 * `environment` and `instance` are still accepted by `init()` and still describe the deployment,
 * but the ingest API has no field for any of them, so nothing here reads them. They reach a custom
 * `Transport` unchanged.
 */
export interface HttpTransportOptions {
  webhookUrl: string;
  /** `X-Api-Key` header, typically `<projectId>.<secret>`. Omitted from the request when unset. */
  apiKey?: string;
  /**
   * Git SHA of the running build. Together with the repo fields and `branch` this is everything a
   * fixer agent needs to check out exactly the code that failed and cut a fix branch from it.
   *
   * The SHA matters more than the branch: by the time an agent acts, the branch head has usually
   * moved, and branching from the head means fixing code that is not what crashed.
   */
  commit?: string;
  /** Branch the build came from — the base a fix branch and its PR should target. */
  branch?: string;
  /** Only read to derive `repoName`/`repoOwner`; not sent as a field of its own. */
  repository?: string;
  /** Falls back to parsing `repository` when unset — see `parseGitHubRepo` below. */
  repoName?: string;
  repoOwner?: string;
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
 * Renders the whole cause chain as one readable trace for `rawTrace`, outermost first with
 * `Caused by:` beneath — the convention `printStackTrace()` uses, so it reads the way anyone
 * looking at a real stack trace expects.
 *
 * This is the only field the full chain survives in. `errorMessage`/`exceptionType`/`stackTrace`
 * describe the root cause alone, so without this a wrapped error would arrive with no trace of
 * what wrapped it.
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

    // The root-cause exception, flattened: the ingest API has one slot for one exception, not a
    // chain. The chain is not lost — `rawTrace` below renders all of it, `Caused by:` and all.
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
          ...(this.apiKey ? { 'X-Api-Key': this.apiKey } : {}),
        },
        // Exactly the ingest API's documented fields, and nothing else. The library captures a
        // great deal more — the full cause chain, per-frame properties, code frames, package
        // attribution, the fingerprint, the in-process dedup counts — and all of it is still
        // built and still reaches `onCapture`; it simply has no field here to travel in. A custom
        // `Transport` is the way to send it somewhere that does.
        body: JSON.stringify({
          repoName: this.repoName,
          repoOwner: this.repoOwner,
          errorMessage: root?.message || '(no message)',
          exceptionType: root?.type,
          stackTrace: frames.length > 0 ? frames : [FALLBACK_FRAME],
          rawTrace: renderRawTrace(error.chain),
          occurredAt: error.timestamp,
          commitHash: this.commit,
          branchName: this.branch,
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
