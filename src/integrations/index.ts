/**
 * Framework and logger integrations.
 *
 * Every integration is the same three lines of real work — read the library's error hook, pull
 * context out of what it hands you, pass both to `captureError` — so adding one is deliberately
 * mechanical. See the "Adding an integration" section of the README.
 *
 * Two rules hold for all of them:
 *
 *  1. **Observe, never intervene.** Prefer whichever hook the library offers that does not own the
 *     outcome (`onError` over `setErrorHandler`), and where no such hook exists, forward onward
 *     exactly as received — the error to Express's `next`, the arguments to pino's `method`. An
 *     error reporter that changes what the application does about an error is a worse bug than the
 *     one it was installed to find.
 *  2. **Build context centrally**, through `httpContext` or `logContext`. The first strips the query
 *     string, which is a security control; re-implementing that per integration guarantees one of
 *     them eventually omits it.
 *
 * None of these import their library — the shapes are structural interfaces — so this package stays
 * dependency-free and every integration is safe to load whatever the app uses.
 */
export { expressErrorHandler } from './express';
export { fastifyOnError } from './fastify';
export { koaErrorListener } from './koa';
export { httpContext, safely, type HttpContextInput } from './http';
export { pinoLogMethod, type PinoOptions } from './pino';
export { winstonErrorListener, type WinstonOptions } from './winston';
export { DEFAULT_LEVELS, findError, logContext, resetLoggerWarning } from './logger';
