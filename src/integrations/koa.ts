import { captureError } from '../index';
import { httpContext, safely } from './http';

/**
 * Koa error listener.
 *
 * Koa already funnels every error its middleware chain does not handle into `app.on('error')`, and
 * that event is observation-only — attaching to it cannot change the response. So unlike Express,
 * nothing here needs to forward anything onward.
 *
 * ```ts
 * app.on('error', koaErrorListener());
 * ```
 */
export function koaErrorListener() {
  return function crashHealKoaError(error: unknown, ctx: KoaContext): void {
    try {
      captureError(error, safely(() => context(ctx)));
    } catch {
      // Never let reporting break the request.
    }
  };
}

interface KoaContext {
  method?: string;
  url?: string;
  originalUrl?: string;
  /** koa-router and @koa/router set this once a route matches. */
  _matchedRoute?: string;
  headers?: Record<string, unknown>;
  request?: { header?: Record<string, unknown>; headers?: Record<string, unknown> };
}

function context(ctx: KoaContext): Record<string, unknown> {
  if (!ctx || typeof ctx !== 'object') return {};

  return httpContext({
    method: ctx.method,
    url: ctx.originalUrl ?? ctx.url,
    // Koa itself has no router, so a pattern only exists when koa-router is in use. Absent it,
    // httpContext falls back to the concrete path.
    route: ctx._matchedRoute,
    headers: ctx.headers ?? ctx.request?.header ?? ctx.request?.headers,
  });
}
