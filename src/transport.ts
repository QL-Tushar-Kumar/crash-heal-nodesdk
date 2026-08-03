import type { CapturedError } from './types';

/**
 * Ships payloads to sentinel over plain HTTP JSON.
 *
 * No dependencies by design. This library is preloaded into every service in the fleet, so every
 * dependency it carries becomes a dependency of everything — and a transitive CVE in a telemetry
 * client is a bad way to find that out. Node's built-in fetch covers it.
 */
export interface Transport {
  send(error: CapturedError): Promise<void>;
}

export interface HttpTransportOptions {
  endpoint: string;
  serviceName: string;
  serviceVersion: string;
  timeoutMs?: number;
}

export class HttpTransport implements Transport {
  private readonly endpoint: string;
  private readonly serviceName: string;
  private readonly serviceVersion: string;
  private readonly timeoutMs: number;

  constructor(options: HttpTransportOptions) {
    this.endpoint = options.endpoint;
    this.serviceName = options.serviceName;
    this.serviceVersion = options.serviceVersion;
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  /**
   * Never rejects.
   *
   * Telemetry that can break the application it observes is worse than no telemetry. A sentinel
   * outage, a DNS failure or a hung socket has to be invisible to the caller, so every failure
   * path here ends in a stderr line and nothing else.
   */
  async send(error: CapturedError): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sentinel-service': this.serviceName,
          'x-sentinel-service-version': this.serviceVersion,
        },
        body: JSON.stringify({
          service: { name: this.serviceName, version: this.serviceVersion },
          runtime: {
            language: 'nodejs',
            version: process.version,
            pid: process.pid,
          },
          error,
        }),
        signal: controller.signal,
      });

      // fetch resolves on 4xx and 5xx — it only rejects on network-level failure. Without this
      // check a rejected or misrouted webhook is indistinguishable from a delivered one, which is
      // precisely the failure an error reporter must not have.
      if (!response.ok) {
        process.stderr.write(`[sentinel] endpoint returned ${response.status} ${response.statusText}\n`);
      } else if (process.env.SENTINEL_DEBUG === 'true') {
        process.stderr.write(`[sentinel] delivered ${response.status} to ${this.endpoint}\n`);
      }
    } catch (sendError) {
      process.stderr.write(`[sentinel] delivery failed: ${(sendError as Error).message}\n`);
    } finally {
      clearTimeout(timer);
    }
  }
}
