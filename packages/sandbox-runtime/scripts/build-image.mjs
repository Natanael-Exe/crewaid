#!/usr/bin/env node
/**
 * Put the sandbox image on Runtime (D-217), one of two ways:
 *
 *   RUNTIME_API_KEY=… pnpm --filter @crewaid/sandbox-runtime build-image v0.0.9
 *   RUNTIME_API_KEY=… pnpm --filter @crewaid/sandbox-runtime build-image v0.0.9 \
 *     --from ghcr.io/natanael-exe/crewaid-sandbox:0.0.9 --latest
 *
 * Without `--from`, Runtime builds infra/sandbox-image/Dockerfile on its own
 * builders, with the repo root as the context (the Dockerfile's context is
 * the repo root, and its .dockerignore applies). Nothing is built locally or
 * pushed anywhere. On an account without credit, Runtime's builder refuses
 * outbound requests after about sixty in one step (measured 2026-10-13), and
 * the image's apt step makes several hundred, so that build fails there.
 *
 * With `--from`, Runtime imports the image the release workflow already built
 * and smoke-tested on GHCR, which is the same Dockerfile at that tag. That
 * package is public, so Runtime pulls it without a login. No RUN step runs, so
 * the builder's limit does not apply. GHCR tags drop the release's `v`.
 *
 * Either way each run is the next version of `crewaid-sandbox` on Runtime and
 * takes the given tag. `--latest` also moves `crewaid-sandbox:latest` to it,
 * which is what a deployment following releases names in
 * `SANDBOX_RUNTIME_IMAGE` (D-219); the release workflow passes it for the
 * newest release only.
 *
 * The start command is `crewaid-runtime-start`, which binds the home kept in
 * `/workspace` over `/home/bot` and then runs the entrypoint; the provider
 * switches a computer only to an image that starts with it. The ready check
 * is the bridge's port, so a create answers once the desktop is up. Runtime
 * runs it as the sandbox user, uid 1000, which is the image's `bot`, on create
 * and after a switch — the provider launches the desktop itself after
 * anything else.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Runtime } from 'withruntime';

const IMAGE_NAME = 'crewaid-sandbox';
const BRIDGE_PORT = 7070;
const REQUEST_TIMEOUT_MS = 15 * 60_000;
const RELEASE_LABEL = 'crewaid-release';
const LATEST = `${IMAGE_NAME}:latest`;
const IN_PROGRESS_STATES = new Set(['queued', 'building', 'making']);
// The provider's RUNTIME_START_COMMAND; its tests read this file to keep the two equal.
export const START_COMMAND = '/usr/local/bin/crewaid-runtime-start';
const USAGE =
  'usage: build-image.mjs <tag> [--from <registry image>] [--latest]\n' +
  '   e.g. build-image.mjs v0.0.9\n' +
  '        build-image.mjs v0.0.9 --from ghcr.io/natanael-exe/crewaid-sandbox:0.0.9 --latest';

const START = {
  argv: [START_COMMAND],
  cwd: '/home/bot',
  readyPort: BRIDGE_PORT,
  readyTimeoutSeconds: 180,
};

/** Returns true when Runtime rejects `images.create.tags` as not implemented (HTTP 501). */
export function isCreateTagsUnsupported(error) {
  if (typeof error !== 'object' || error === null) return false;
  const status = 'status' in error ? error.status : undefined;
  const code = 'code' in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return status === 501 && code === 'not_implemented' && /\btags\b/i.test(message);
}

/** Returns true when Runtime's post-build `:tag` endpoint is unavailable (501 or 404). */
function isTagEndpointUnsupported(error) {
  if (typeof error !== 'object' || error === null) return false;
  const status = 'status' in error ? error.status : undefined;
  const code = 'code' in error ? error.code : undefined;
  return (
    (status === 501 && code === 'not_implemented') ||
    (status === 404 && (code === 'route_not_found' || code === 'not_found' || code === undefined))
  );
}

async function untilReady(images, created, { requestOptions, pollMs }) {
  let image = created;
  while (IN_PROGRESS_STATES.has(image.state)) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, pollMs));
    image = await images.get(image.id, requestOptions);
  }
  if (image.state !== 'ready') {
    throw new Error(`Image ${image.id} ${image.state}: ${image.error ?? 'no error given'}`);
  }
  return image;
}

/**
 * Import a release's registry image through Runtime's v2 routes, and point
 * `crewaid-sandbox:latest` at it when it is the newest release.
 *
 * v2 takes a tag only as part of the name, so one create sets one tag. Its docs
 * do not say whether a tagged import also moves `latest`, so this looks, and
 * imports a second time only when it did not. For an older release the same
 * look catches `latest` being pulled back.
 */
export async function importReleaseImage(
  images,
  { tag, from, latest, build, log = console.log, timeoutMs = REQUEST_TIMEOUT_MS, pollMs = 1000 },
) {
  const requestOptions = { timeoutMs };
  const idOf = async (ref) => {
    try {
      return (await images.get(ref, requestOptions)).id;
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  };
  const importAs = async (ref) => {
    const created = await images.create(
      { name: ref, labels: { [RELEASE_LABEL]: tag }, image: from, build, start: START },
      requestOptions,
    );
    const image = await untilReady(images, created, { requestOptions, pollMs });
    const named = await idOf(ref);
    if (named !== image.id) throw new Error(`${ref} points to ${named} instead of ${image.id}.`);
    log(`Verified Runtime image ${ref} (${image.id}).`);
    return image;
  };

  const before = await idOf(LATEST);
  const image = await importAs(`${IMAGE_NAME}:${tag}`);
  const after = await idOf(LATEST);
  if (latest) return after === image.id ? image : importAs(LATEST);
  if (after !== before) {
    throw new Error(
      `Importing ${tag}, which is not the newest release, moved ${LATEST} from ${before} to ${after}. ` +
        'Import the newest release again.',
    );
  }
  return image;
}

/**
 * Creates a Runtime image version, follows build logs through both v1
 * (`queued`/`building`) and v2 (`making`) states, and falls back gracefully
 * when Runtime rejects `images.create.tags` with 501 `not_implemented`.
 */
export async function publishRuntimeImage(
  images,
  {
    tag,
    source,
    latest,
    build,
    onLog,
    onWarn = (message) => console.warn(message),
    timeoutMs = REQUEST_TIMEOUT_MS,
    pollMs = 1000,
  },
) {
  const requestOptions = { timeoutMs };
  const baseInput = {
    name: IMAGE_NAME,
    labels: { [RELEASE_LABEL]: tag },
    ...source,
    build,
    start: START,
  };

  let createdWithoutTags = false;
  let image;
  try {
    image = await images.create(
      { ...baseInput, tags: latest ? [tag, 'latest'] : [tag] },
      requestOptions,
    );
  } catch (error) {
    if (!isCreateTagsUnsupported(error)) throw error;
    if (!latest) {
      throw new Error(
        `Runtime rejected images.create.tags (501 not_implemented), and omitting tags would move ` +
          `${IMAGE_NAME}:latest to non-latest release ${tag}.`,
        { cause: error },
      );
    }
    // Runtime's API assigns `latest` automatically when `name` is set and `tags` is omitted.
    createdWithoutTags = true;
    onWarn(
      `Runtime rejected images.create.tags (501 not_implemented); retrying without explicit tags so ${IMAGE_NAME}:latest advances to ${tag}.`,
    );
    image = await images.create(baseInput, requestOptions);
  }

  if (onLog && typeof images.followLogs === 'function') {
    image = await images.followLogs(image.id, onLog, { ...requestOptions, pollMs });
  }
  image = await untilReady(images, image, { requestOptions, pollMs });

  let versionTagApplied = !createdWithoutTags;
  if (createdWithoutTags && typeof images.tag === 'function') {
    try {
      image = await images.tag(image.id, tag, requestOptions);
      versionTagApplied = true;
    } catch (error) {
      if (!isTagEndpointUnsupported(error)) throw error;
      const current = await images.resolve(`${IMAGE_NAME}:latest`, requestOptions);
      if (current.id !== image.id) {
        throw new Error(`${IMAGE_NAME}:latest points to ${current.id} instead of ${image.id}.`);
      }
      onWarn(
        `Runtime does not expose post-build image tagging yet; ${IMAGE_NAME}:latest points to ${image.id} (label ${RELEASE_LABEL}=${tag}) without a separate ${tag} tag.`,
      );
    }
  }

  return { image, versionTagApplied };
}

/**
 * Runtime's v2 image routes, which the pinned SDK does not wrap. Nothing here
 * goes through the SDK's own image calls: those answer with the same image's ID
 * in an older form, and the two never compare equal.
 */
export function registryImagesV2(runtime) {
  const get = (ref, options) =>
    runtime.transport.json({
      method: 'GET',
      path: `/v2/images/${encodeURIComponent(ref)}`,
      ...options,
    });
  return {
    create({ start: { argv, ...start }, build: { memoryMiB, ...build }, ...input }, options) {
      return runtime.transport.json({
        method: 'POST',
        path: '/v2/images',
        body: {
          ...input,
          start: { ...start, cmd: argv },
          build: {
            ...build,
            ...(memoryMiB === undefined ? {} : { memoryGB: Math.ceil(memoryMiB / 1024) }),
          },
        },
        ...options,
      });
    },
    get,
  };
}

function builderSize() {
  const vcpu = Number(process.env.RUNTIME_BUILD_VCPU ?? '');
  const memoryMiB = Number(process.env.RUNTIME_BUILD_MEMORY_MIB ?? '');
  return {
    ...(Number.isInteger(vcpu) && vcpu > 0 ? { vcpu } : {}),
    ...(Number.isInteger(memoryMiB) && memoryMiB > 0 ? { memoryMiB } : {}),
  };
}

async function main(args) {
  const tag = args[0] ?? '';
  const fromAt = args.indexOf('--from');
  const from = fromAt === -1 ? null : (args[fromAt + 1] ?? '');
  const latest = args.includes('--latest');
  const extra = args.filter(
    (arg, i) => i !== 0 && i !== fromAt && i !== fromAt + 1 && arg !== '--latest',
  );
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(tag) ||
    tag === 'latest' ||
    from === '' ||
    extra.length > 0
  ) {
    console.error(USAGE);
    process.exit(2);
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const runtime = new Runtime();
  const started = Date.now();
  // Runtime's default builder is 2 vCPU / 4 GiB, the most an account
  // without credit may use. A funded account can ask for a faster one with
  // RUNTIME_BUILD_VCPU / RUNTIME_BUILD_MEMORY_MIB; the hour covers the slow one.
  const build = { ...builderSize(), timeoutSeconds: 3600 };

  const { image, versionTagApplied } =
    from === null
      ? await publishRuntimeImage(runtime.images, {
          tag,
          source: {
            dockerfile: readFileSync(join(root, 'infra/sandbox-image/Dockerfile'), 'utf8'),
            contextDir: root,
          },
          latest,
          build,
          onLog: (line) => process.stdout.write(`${line.text}\n`),
        })
      : {
          image: await importReleaseImage(registryImagesV2(runtime), { tag, from, latest, build }),
          versionTagApplied: true,
        };

  const minutes = ((Date.now() - started) / 60_000).toFixed(1);
  const how = from === null ? 'built from the Dockerfile' : `imported from ${from}`;
  const ref = versionTagApplied ? `${IMAGE_NAME}:${tag}` : `${IMAGE_NAME}:latest`;
  console.log(`\n${ref} (${image.id}) ${how} in ${minutes} min`);
  console.log(
    latest
      ? `${IMAGE_NAME}:latest now names it; computers following it switch on their next start`
      : `SANDBOX_RUNTIME_IMAGE=${IMAGE_NAME}:${tag}`,
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  await main(process.argv.slice(2));
}
