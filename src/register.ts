/**
 * Preload entry point — Node's answer to `-javaagent`.
 *
 *   NODE_OPTIONS="--enable-source-maps --require sentinel-node/register" node app.js
 *
 * Running before user code is what makes the stack-trace hook reliable: it is installed before any
 * application Error exists and before any other library can claim `Error.prepareStackTrace`.
 *
 * `--enable-source-maps` is not optional for a TypeScript service. Without it Node never loads the
 * maps, `findSourceMap` returns undefined, and every reported location points into `dist/` — which
 * a fixer agent cloning the repo cannot act on.
 */
import { init } from './index';

init({
  endpoint: process.env.SENTINEL_ENDPOINT,
  serviceName: process.env.SENTINEL_SERVICE_NAME,
  serviceVersion: process.env.SENTINEL_SERVICE_VERSION,
  commit: process.env.SENTINEL_COMMIT,
  repository: process.env.SENTINEL_REPOSITORY,
  environment: process.env.SENTINEL_ENVIRONMENT,
  applicationRoots: process.env.SENTINEL_APPLICATION_ROOTS
    ? process.env.SENTINEL_APPLICATION_ROOTS.split(',').map((root) => root.trim())
    : undefined,
  captureUnhandled: process.env.SENTINEL_CAPTURE_UNHANDLED !== 'false',
  spoolDir: process.env.SENTINEL_SPOOL_DIR,
});

if (!process.env.SENTINEL_ENDPOINT) {
  process.stderr.write('[sentinel] SENTINEL_ENDPOINT unset; capturing but not delivering\n');
}
