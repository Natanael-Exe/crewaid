import { describe, expect, it, vi } from 'vitest';

import {
  START_COMMAND,
  importReleaseImage,
  isCreateTagsUnsupported,
  publishRuntimeImage,
  registryImagesV2,
} from './build-image.mjs';

function notImplemented(message) {
  const error = new Error(message);
  error.status = 501;
  error.code = 'not_implemented';
  return error;
}

describe('build-image.mjs Runtime image publishing', () => {
  const baseParams = {
    tag: 'v0.1.16',
    source: { image: 'ghcr.io/natanael-exe/crewaid-sandbox:0.1.16' },
    build: { timeoutSeconds: 3600 },
    pollMs: 1,
    onLog: () => {},
  };

  it('passes tags and crewaid-release label directly when Runtime supports images.create.tags', async () => {
    const createCalls = [];
    const tagCalls = [];
    const images = {
      create: vi.fn(async (input) => {
        createCalls.push(input);
        return { id: 'img-1', state: 'queued', tags: [] };
      }),
      followLogs: vi.fn(async () => ({ id: 'img-1', state: 'ready', tags: ['v0.1.16', 'latest'] })),
      get: vi.fn(),
      tag: vi.fn(async (id, tag) => {
        tagCalls.push([id, tag]);
        return { id, state: 'ready', tags: [tag] };
      }),
    };

    const result = await publishRuntimeImage(images, {
      ...baseParams,
      latest: true,
      onWarn: () => {},
    });

    expect(result.image.id).toBe('img-1');
    expect(result.versionTagApplied).toBe(true);
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toMatchObject({
      name: 'crewaid-sandbox',
      tags: ['v0.1.16', 'latest'],
      labels: { 'crewaid-release': 'v0.1.16' },
      image: 'ghcr.io/natanael-exe/crewaid-sandbox:0.1.16',
      start: { argv: [START_COMMAND], cwd: '/home/bot', readyPort: 7070, readyTimeoutSeconds: 180 },
    });
    expect(tagCalls).toEqual([]);
  });

  it.each([
    notImplemented('`images.tag` is not on Runtime yet.'),
    Object.assign(new Error('This Runtime cell only serves the v2 API.'), {
      status: 404,
      code: 'route_not_found',
    }),
  ])(
    'publishes latest when create-time tags and the legacy tag route are unavailable: %s',
    async (tagError) => {
      const createCalls = [];
      const warnings = [];
      let gets = 0;
      const images = {
        create: vi.fn(async (input) => {
          createCalls.push(input);
          if ('tags' in input) {
            throw notImplemented('`images.create.tags` is not on Runtime yet.');
          }
          return { id: 'img-2', state: 'making', tags: [] };
        }),
        // Simulate followLogs returning early while the v2-backed server still reports `making`.
        followLogs: vi.fn(async () => ({ id: 'img-2', state: 'making', tags: [] })),
        get: vi.fn(async () => {
          gets += 1;
          return gets < 2
            ? { id: 'img-2', state: 'making', tags: [] }
            : { id: 'img-2', state: 'ready', tags: ['latest'] };
        }),
        tag: vi.fn(async () => {
          throw tagError;
        }),
        resolve: vi.fn(async () => ({ id: 'img-2' })),
      };

      const result = await publishRuntimeImage(images, {
        ...baseParams,
        latest: true,
        onWarn: (message) => warnings.push(message),
      });

      expect(createCalls).toHaveLength(2);
      expect(createCalls[0].tags).toEqual(['v0.1.16', 'latest']);
      expect('tags' in createCalls[1]).toBe(false);
      expect(createCalls[1].name).toBe('crewaid-sandbox');
      expect(createCalls[1].labels).toEqual({ 'crewaid-release': 'v0.1.16' });
      expect(gets).toBe(2);
      expect(result.image.id).toBe('img-2');
      expect(result.image.state).toBe('ready');
      expect(result.versionTagApplied).toBe(false);
      expect(images.tag).toHaveBeenCalledWith('img-2', 'v0.1.16', expect.any(Object));
      expect(images.resolve).toHaveBeenCalledWith('crewaid-sandbox:latest', expect.any(Object));
      expect(warnings.some((line) => line.includes('crewaid-sandbox:latest'))).toBe(true);
    },
  );

  it('applies post-build version tag when images.create.tags is 501 but images.tag succeeds', async () => {
    const images = {
      create: vi.fn(async (input) => {
        if ('tags' in input) throw notImplemented('`images.create.tags` is not on Runtime yet.');
        return { id: 'img-3', state: 'ready', tags: ['latest'] };
      }),
      followLogs: vi.fn(async () => ({ id: 'img-3', state: 'ready', tags: ['latest'] })),
      get: vi.fn(),
      tag: vi.fn(async () => ({ id: 'img-3', state: 'ready', tags: ['latest', 'v0.1.16'] })),
    };

    const result = await publishRuntimeImage(images, {
      ...baseParams,
      latest: true,
      onWarn: () => {},
    });

    expect(result.versionTagApplied).toBe(true);
    expect(images.tag).toHaveBeenCalledWith('img-3', 'v0.1.16', expect.any(Object));
  });

  it('refuses to silently move latest when images.create.tags is 501 and --latest is NOT set', async () => {
    const images = {
      create: vi.fn(async () => {
        throw notImplemented('`images.create.tags` is not on Runtime yet.');
      }),
      followLogs: vi.fn(),
      get: vi.fn(),
      tag: vi.fn(),
    };

    await expect(publishRuntimeImage(images, { ...baseParams, latest: false })).rejects.toThrow(
      /images\.create\.tags.*latest/i,
    );
    expect(images.create).toHaveBeenCalledTimes(1);
  });

  it('does not swallow unrelated 501 errors from images.create', async () => {
    const images = {
      create: vi.fn(async () => {
        throw notImplemented('`images.create.context` is not on Runtime yet.');
      }),
      followLogs: vi.fn(),
      get: vi.fn(),
      tag: vi.fn(),
    };

    await expect(publishRuntimeImage(images, { ...baseParams, latest: true })).rejects.toThrow(
      /images\.create\.context/,
    );
    expect(images.create).toHaveBeenCalledTimes(1);
  });

  it('throws when the image finishes in failed state', async () => {
    const images = {
      create: vi.fn(async () => ({ id: 'img-bad', state: 'making' })),
      followLogs: vi.fn(async () => ({ id: 'img-bad', state: 'failed', error: 'pull denied' })),
      get: vi.fn(),
      tag: vi.fn(),
    };

    await expect(publishRuntimeImage(images, { ...baseParams, latest: true })).rejects.toThrow(
      /img-bad failed: pull denied/,
    );
  });

  it('detects only 501 not_implemented errors naming tags', () => {
    expect(
      isCreateTagsUnsupported(notImplemented('`images.create.tags` is not on Runtime yet.')),
    ).toBe(true);
    expect(
      isCreateTagsUnsupported(notImplemented('`images.create.context` is not on Runtime yet.')),
    ).toBe(false);
    const badRequest = Object.assign(new Error('invalid tags'), {
      status: 400,
      code: 'invalid_request',
    });
    expect(isCreateTagsUnsupported(badRequest)).toBe(false);
  });
});

/**
 * Runtime's v2 image routes: one name with an optional tag per create, IDs in
 * one form, and unknown fields refused.
 */
function fakeV2({ latest = null, tagMovesLatest = false, failWith } = {}) {
  const refs = new Map(latest === null ? [] : [['crewaid-sandbox:latest', latest]]);
  const states = new Map();
  const creates = [];
  const json = vi.fn(async ({ method, path, body }) => {
    if (method === 'POST') {
      if ('tags' in body) throw Object.assign(new Error('unknown field tags'), { status: 400 });
      creates.push(body);
      const id = `img_${creates.length}`;
      refs.set(body.name, id);
      if (tagMovesLatest) refs.set('crewaid-sandbox:latest', id);
      states.set(id, 'making');
      return { id, state: 'making' };
    }
    const ref = decodeURIComponent(path.replace('/v2/images/', ''));
    const id = refs.get(ref) ?? ref;
    if (!states.has(id) && id !== latest) {
      throw Object.assign(new Error('No such image.'), { status: 404 });
    }
    if (failWith !== undefined) return { id, state: 'failed', error: failWith };
    states.set(id, 'ready');
    return { id, state: 'ready' };
  });
  return { api: registryImagesV2({ transport: { json } }), creates, refs };
}

describe('build-image.mjs release import', () => {
  const release = {
    tag: 'v0.1.35',
    from: 'ghcr.io/natanael-exe/crewaid-sandbox:0.1.35',
    build: { memoryMiB: 4096, timeoutSeconds: 3600 },
    pollMs: 1,
    log: () => {},
  };

  it('names the release tag in the image name, the only place v2 takes one', async () => {
    const { api, creates } = fakeV2({ tagMovesLatest: true });
    await importReleaseImage(api, { ...release, latest: true });
    expect(creates).toEqual([
      {
        name: 'crewaid-sandbox:v0.1.35',
        labels: { 'crewaid-release': 'v0.1.35' },
        image: release.from,
        start: {
          cmd: [START_COMMAND],
          cwd: '/home/bot',
          readyPort: 7070,
          readyTimeoutSeconds: 180,
        },
        build: { memoryGB: 4, timeoutSeconds: 3600 },
      },
    ]);
  });

  it('imports latest as well when the release tag did not move it', async () => {
    const { api, creates, refs } = fakeV2({ latest: 'img_old' });
    await importReleaseImage(api, { ...release, latest: true });
    expect(creates.map(({ name }) => name)).toEqual([
      'crewaid-sandbox:v0.1.35',
      'crewaid-sandbox:latest',
    ]);
    expect(refs.get('crewaid-sandbox:latest')).toBe('img_2');
  });

  it('publishes the first latest on an account that has none', async () => {
    const { api, refs } = fakeV2();
    await importReleaseImage(api, { ...release, latest: true });
    expect(refs.get('crewaid-sandbox:latest')).toBe('img_2');
  });

  it('leaves latest alone for an older release, and says so if Runtime moved it', async () => {
    const kept = fakeV2({ latest: 'img_old' });
    await importReleaseImage(kept.api, { ...release, latest: false });
    expect(kept.refs.get('crewaid-sandbox:latest')).toBe('img_old');
    expect(kept.creates).toHaveLength(1);

    const moved = fakeV2({ latest: 'img_old', tagMovesLatest: true });
    await expect(importReleaseImage(moved.api, { ...release, latest: false })).rejects.toThrow(
      /moved crewaid-sandbox:latest from img_old to img_1/,
    );
  });

  it("stops with Runtime's reason when the import fails", async () => {
    const { api, creates } = fakeV2({ failWith: 'pull denied' });
    await expect(importReleaseImage(api, { ...release, latest: true })).rejects.toThrow(
      /img_1 failed: pull denied/,
    );
    expect(creates).toHaveLength(1);
  });
});
