/**
 * Preload entry point — Node's answer to `-javaagent`.
 *
 *   NODE_OPTIONS="--enable-source-maps --require crash-heal-nodesdk/register" node app.js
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
  webhookUrl: process.env.CRASH_HEAL_WEBHOOK_URL,
  apiKey: process.env.CRASH_HEAL_API_KEY,
  serviceName: process.env.CRASH_HEAL_SERVICE_NAME,
  serviceVersion: process.env.CRASH_HEAL_SERVICE_VERSION,
  commit: process.env.CRASH_HEAL_COMMIT || process.env.GIT_COMMIT,
  branch: branchFromEnv(),
  repository: process.env.CRASH_HEAL_REPOSITORY,
  // Only needed when `repository` isn't a GitHub URL the transport can parse itself.
  repoName: process.env.CRASH_HEAL_REPO_NAME,
  repoOwner: process.env.CRASH_HEAL_REPO_OWNER,
  environment: process.env.CRASH_HEAL_ENVIRONMENT,
  applicationRoots: process.env.CRASH_HEAL_APPLICATION_ROOTS
    ? process.env.CRASH_HEAL_APPLICATION_ROOTS.split(',').map((root) => root.trim())
    : undefined,
  captureUnhandled: process.env.CRASH_HEAL_CAPTURE_UNHANDLED !== 'false',
  spoolDir: process.env.CRASH_HEAL_SPOOL_DIR,
  dedup: dedupFromEnv(),
});

/**
 * The branch the running build came from, so a fix branch can be cut from the right base.
 *
 * Falls back to Jenkins' own variable names, because a deployment template that already forwards
 * `BRANCH_NAME` or `GIT_BRANCH` into the container then needs no extra wiring. Note that these are
 * set during the *build*, not inside the running container — whatever deploys the image has to pass
 * them through explicitly, under either name.
 *
 * `GIT_BRANCH` arrives from the Jenkins git plugin as a remote-tracking ref (`origin/main`). That
 * is not a branch a PR can target, so a leading `origin/` is stripped. Nothing else is touched:
 * `feature/x` keeps its slash.
 */
function branchFromEnv(): string | undefined {
  const raw = process.env.CRASH_HEAL_BRANCH || process.env.BRANCH_NAME || process.env.GIT_BRANCH;
  return raw ? raw.replace(/^origin\//, '') : undefined;
}

/**
 * `CRASH_HEAL_DEDUP=false` reports every occurrence; the two numbers tune the in-process gate.
 *
 * A malformed value falls back to the default rather than throwing. This runs during preload, so an
 * exception here takes down the application at startup — an error reporter must never be the reason
 * a service fails to boot.
 */
function dedupFromEnv() {
  if (process.env.CRASH_HEAL_DEDUP === 'false') {
    return false as const;
  }
  return {
    cooldownMs: positiveInt(process.env.CRASH_HEAL_DEDUP_COOLDOWN_MS),
    maxEntries: positiveInt(process.env.CRASH_HEAL_DEDUP_MAX_ENTRIES),
  };
}

function positiveInt(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

if (!process.env.CRASH_HEAL_WEBHOOK_URL) {
  process.stderr.write('[crash-heal] CRASH_HEAL_WEBHOOK_URL unset; capturing but not delivering\n');
}
