/**
 * Shared context extraction for HTTP integrations.
 *
 * Every integration needs the same four facts and has the same two ways to get them wrong, so this
 * exists to make the decisions once rather than per framework:
 *
 *  - the query string is dropped. Tokens and API keys routinely live there and this payload leaves
 *    the process. That is a security control, and a control re-implemented in five files is a
 *    control that will eventually be missing from one of them.
 *  - `http.route` is the route *pattern* (`/orders/:id`), not the concrete path. The pattern is
 *    stable across requests, which is what makes it useful for grouping — the same reasoning behind
 *    normalising messages before fingerprinting (see `fingerprint.ts`).
 *
 * Anything an integration cannot determine is simply omitted.
 */
export interface HttpContextInput {
  method?: string;
  /** Full request URL or path; the query string is stripped here, so callers need not bother. */
  url?: string;
  /** The matched route pattern, when the framework exposes one. */
  route?: string;
  headers?: Record<string, unknown> | undefined;
}

/** Header names carrying a request id, in the order they are usually trusted. */
const REQUEST_ID_HEADERS = ['x-request-id', 'x-correlation-id', 'x-amzn-trace-id'];

export function httpContext(input: HttpContextInput): Record<string, unknown> {
  const path = stripQuery(input.url);

  const context: Record<string, unknown> = {
    'http.method': input.method,
    'http.path': path,
    // Falling back to the concrete path keeps the field always populated; a framework that cannot
    // report a pattern should still say *something* about where the error came from.
    'http.route': input.route ?? path,
    'http.request_id': requestId(input.headers),
  };

  for (const key of Object.keys(context)) {
    if (context[key] === undefined) delete context[key];
  }
  return context;
}

function stripQuery(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  return url.split('?')[0];
}

function requestId(headers: Record<string, unknown> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers[name];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/**
 * Wraps context extraction so a malformed or unexpected request object cannot escape into the
 * application. Integrations sit directly in a framework's error path, where throwing would turn a
 * handled error into an unhandled one.
 */
export function safely(extract: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return extract();
  } catch {
    return {};
  }
}
