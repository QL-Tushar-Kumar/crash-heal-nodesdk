import { captureError } from '../index';
import { httpContext, safely } from './http';

/**
 * Fastify `onError` hook.
 *
 * Deliberately the hook rather than `setErrorHandler`. `setErrorHandler` *owns* the response —
 * installing one replaces whatever the application had and changes what clients receive. `onError`
 * observes and returns, leaving Fastify's own error handling untouched. That is the same reasoning
 * behind using `uncaughtExceptionMonitor` for crashes: an observability tool should never be the
 * thing that decides what the application does about an error.
 *
 * ```ts
 * fastify.addHook('onError', fastifyOnError());
 * ```
 */
export function fastifyOnError() {
  return function crashHealOnError(
    request: FastifyRequest,
    _reply: unknown,
    error: unknown,
    done: () => void,
  ): void {
    try {
      captureError(error, safely(() => context(request)));
    } catch {
      // Never let reporting break the request.
    }
    done();
  };
}

interface FastifyRequest {
  method?: string;
  url?: string;
  /** Fastify 4.10+ and 5.x. */
  routeOptions?: { url?: string };
  /** Fastify 4.x before routeOptions existed. */
  routerPath?: string;
  headers?: Record<string, unknown>;
}

function context(request: FastifyRequest): Record<string, unknown> {
  return httpContext({
    method: request.method,
    url: request.url,
    // Both spellings are checked because the property moved in Fastify 4.10; reading only the new
    // one would silently degrade older services to a concrete path.
    route: request.routeOptions?.url ?? request.routerPath,
    headers: request.headers,
  });
}
