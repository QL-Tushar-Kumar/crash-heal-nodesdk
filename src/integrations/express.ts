import { captureError } from '../index';
import { httpContext, safely } from './http';

/**
 * Connect-style error middleware — Express 4 and 5, Connect, and anything Connect-compatible.
 *
 * Web frameworks are the main blind spot for process-level capture, because catching route errors
 * is precisely what they are for. Measured against real versions:
 *
 *   Express 5 — sync *and* async route errors reach error middleware, so nothing escapes to the
 *               process and this handler is the only thing that sees them
 *   Express 4 — sync errors reach it; an async handler's rejection reaches no middleware at all and
 *               becomes an unhandled rejection. That is Express 4's own behaviour and why
 *               `express-async-errors` exists; add it, and Express 4 becomes equivalent.
 */
export function expressErrorHandler() {
  // Express identifies error middleware by arity: it must declare exactly four parameters. With
  // three it silently registers as ordinary middleware and never runs — which looks like "capture
  // is broken" with nothing in any log to explain it. Do not trim `next`.
  return function crashHealErrorHandler(
    error: unknown,
    request: ExpressRequest,
    _response: unknown,
    next: (error?: unknown) => void,
  ): void {
    try {
      captureError(error, safely(() => context(request)));
    } catch {
      // Reporting must never be the reason a request fails.
    }
    // Hand the error onward untouched. Swallowing it would suppress the application's own error
    // page and change the response the client sees.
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

function context(request: ExpressRequest): Record<string, unknown> {
  return httpContext({
    method: request.method,
    url: request.originalUrl ?? request.url,
    // Express exposes the pattern on `req.route`, and a mounted router needs the mount prefix to
    // make it whole: baseUrl '/api' + route '/orders/:id' -> '/api/orders/:id'.
    route: request.route?.path ? `${request.baseUrl ?? ''}${request.route.path}` : undefined,
    headers: request.headers,
  });
}
