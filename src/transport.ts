import type { CapturedError } from './types';
import process from 'process';

/**
 * Ships payloads to sentinel over plain HTTP JSON.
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
  endpoint: string;
  serviceName: string;
  serviceVersion: string;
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
  environment?: string;
  instance?: string;
  timeoutMs?: number;
}

export class HttpTransport implements Transport {
  private readonly endpoint: string;
  private readonly service: Record<string, string | undefined>;
  private readonly serviceName: string;
  private readonly serviceVersion: string;
  private readonly timeoutMs: number;

  constructor(options: HttpTransportOptions) {
    this.endpoint = options.endpoint;
    this.serviceName = options.serviceName;
    this.serviceVersion = options.serviceVersion;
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
  }

  /**
   * Never rejects; reports the outcome instead.
   *
   * Telemetry that can break the application it observes is worse than no telemetry. A sentinel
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

    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sentinel-service': this.serviceName,
          'x-sentinel-service-version': this.serviceVersion,
          // Also a header, so a receiver can route or drop on the key without reading the body.
          ...(fingerprint ? { 'x-sentinel-fingerprint': fingerprint } : {}),
        },
        body: JSON.stringify({
          service: this.service,
          runtime: {
            // Sentinel records this as context. It is also how a mixed fleet stays readable in
            // /errors: the same claim table now holds both Java and Node defects.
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
        process.stderr.write(`[sentinel] endpoint returned ${response.status} ${response.statusText}\n`);
        return false;
      }
      if (process.env.SENTINEL_DEBUG === 'true') {
        process.stderr.write(`[sentinel] delivered ${response.status} to ${this.endpoint}\n`);
      }
      return true;
    } catch (sendError) {
      process.stderr.write(`[sentinel] delivery failed: ${(sendError as Error).message}\n`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
