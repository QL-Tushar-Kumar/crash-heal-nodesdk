import { captureError } from './index';

/**
 * Connect-style error middleware — Express 4 and 5, Connect, and anything Connect-compatible.
 *
 * Web frameworks are the main blind spot for process-level capture, because catching route errors
 * is precisely what they are for. Measured against real versions:
 *
 *   Express 4 — sync throws go to error middleware; async rejections escape to unhandledRejection
 *   Express 5 — *both* go to error middleware, so nothing reaches the process at all
 *
 * On Express 5 the process handlers see almost nothing from routes, which makes this the difference
 * between capturing your errors and capturing none of them.
 */
export function expressErrorHandler() {
  // Express identifies error middleware by arity: it must declare exactly four parameters, so
  // neither `next` nor the unused generics can be trimmed. Removing one silently turns this into
  // ordinary middleware that never runs.
  return function sentinelErrorHandler(
    error: unknown,
    request: ExpressRequest,
    _response: unknown,
    next: (error?: unknown) => void,
  ): void {
    try {
      captureError(error, requestContext(request));
    } catch {
      // Reporting must never be the reason a request fails.
    }
    // Hand the error onward untouched. Swallowing it here would suppress the application's own
    // error page and change the response the client sees.
    next(error);
  };
}

interface ExpressRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  route?: { path?: string };
  baseUrl?: string;
  headers?: Record<string, unknown>;
}

/**
 * What the fixer agent needs to reproduce the failure.
 *
 * `route` is the *pattern* (`/orders/:id`) rather than the concrete path, so it stays stable across
 * requests — the same reason sentinel fingerprints on a normalised message. The concrete path is
 * kept alongside it for the specific case.
 *
 * The query string is deliberately dropped: tokens and API keys routinely live there, and this
 * payload leaves the process. Headers and bodies are omitted for the same reason.
 */
function requestContext(request: ExpressRequest): Record<string, unknown> {
  if (!request || typeof request !== 'object') return {};

  const raw = request.originalUrl ?? request.url ?? '';
  const path = raw.split('?')[0];
  const route = request.route?.path
    ? `${request.baseUrl ?? ''}${request.route.path}`
    : undefined;

  return {
    'http.method': request.method,
    'http.path': path,
    'http.route': route ?? path,
    'http.request_id':
      (request.headers?.['x-request-id'] as string | undefined) ??
      (request.headers?.['x-correlation-id'] as string | undefined),
  };
}
