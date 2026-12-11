import { describe, expect, it, vi } from 'vitest';

import {
  START_COMMAND,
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

  it('imports and resolves release tags through the native v2 image routes', async () => {
    const ready = { id: 'img-v2', state: 'ready' };
    const json = vi.fn(async () => ready);
    const api = registryImagesV2({
      transport: { json },
      images: { followLogs: vi.fn(async () => ready) },
    });

    await expect(
      publishRuntimeImage(api, {
        ...baseParams,
        build: { memoryMiB: 4096, timeoutSeconds: 3600 },
        latest: true,
      }),
    ).resolves.toEqual({ image: ready, versionTagApplied: true });
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/v2/images',
        body: {
          name: 'crewaid-sandbox',
          labels: { 'crewaid-release': 'v0.1.16' },
          image: baseParams.source.image,
          tags: ['v0.1.16', 'latest'],
          start: {
            cmd: [START_COMMAND],
            cwd: '/home/bot',
            readyPort: 7070,
            readyTimeoutSeconds: 180,
          },
          build: { memoryGB: 4, timeoutSeconds: 3600 },
        },
      }),
    );
    await expect(api.resolve('crewaid-sandbox:latest')).resolves.toEqual(ready);
    expect(json).toHaveBeenLastCalledWith({
      method: 'GET',
      path: '/v2/images/crewaid-sandbox%3Alatest',
    });
  });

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
