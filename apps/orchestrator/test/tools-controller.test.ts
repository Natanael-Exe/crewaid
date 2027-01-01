import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry, CONTAINED_BUILTIN, SENSITIVE_BUILTIN } from '../src/agent/tool-registry.js';
import { ToolsController } from '../src/agent/tools.controller.js';
import type { WebSearchService } from '../src/web-search/web-search.service.js';
import type { VoiceService } from '../src/voice/voice.service.js';

/**
 * `GET /tools` — the directory the composer's palette reads.
 *
 * The assertions are about the contract, not the transport: the list comes
 * from the registry (one source of truth), carries the description the MODEL
 * itself is given, and exposes the reach classification in the operator's
 * vocabulary — "asks approval" is the one fact the palette exists to show.
 */
describe('ToolsController', () => {
  function registryWith(): ToolRegistry {
    const registry = new ToolRegistry();
    registry.register({
      name: 'sample_safe',
      behavior: CONTAINED_BUILTIN,
      build: () =>
        ({
          description: 'A contained sample tool.',
          inputSchema: {},
        }) as never,
    });
    registry.register({
      name: 'sample_asked',
      behavior: SENSITIVE_BUILTIN,
      build: () =>
        ({
          description: 'A sensitive sample tool.',
          inputSchema: {},
        }) as never,
    });
    return registry;
  }

  it('lists every registered tool with its description and reach', async () => {
    const controller = new ToolsController(registryWith());
    const list = await controller.list({ userId: 'user-under-test' });

    expect(list.map((tool) => tool.name)).toEqual(['sample_safe', 'sample_asked']);
    const safe = list.find((tool) => tool.name === 'sample_safe');
    expect(safe).toMatchObject({
      description: 'A contained sample tool.',
      reach: 'contained',
      origin: 'builtin',
    });
    expect(list.find((tool) => tool.name === 'sample_asked')?.reach).toBe('sensitive');

    // A tool with no curated words — an MCP server's, a skill's — still gets
    // a readable alias, label and summary rather than an internal name.
    expect(safe).toMatchObject({
      alias: 'sample-safe',
      label: 'Sample safe',
      summary: 'A contained sample tool.',
    });
  });

  it('gives a built-in its curated user-facing words', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'browser_read',
      behavior: CONTAINED_BUILTIN,
      build: () => ({ description: 'Read the page. Verbatim.', inputSchema: {} }) as never,
    });
    const [info] = await new ToolsController(registry).list({ userId: 'user-under-test' });

    expect(info).toMatchObject({
      name: 'browser_read',
      alias: 'read-page',
      label: 'Read the page',
      summary: 'Reads the current page as text the bot can act on.',
      // The model-facing description is untouched by the rename.
      description: 'Read the page. Verbatim.',
    });
  });

  it('answers with the shared contract shape', async () => {
    // `list` parses its own answer through ListToolsResponseSchema, so a
    // registry entry that cannot be projected fails here rather than on the
    // client.
    const controller = new ToolsController(registryWith());
    await expect(controller.list({ userId: 'user-under-test' })).resolves.toHaveLength(2);
  });

  it('appends web_search and web_fetch when WebSearchService.isAvailable returns true', async () => {
    const webSearch = {
      isAvailable: vi.fn().mockResolvedValue(true),
    } as unknown as WebSearchService;
    const controller = new ToolsController(registryWith(), webSearch);
    const list = await controller.list({ userId: 'user-with-exa' });

    expect(webSearch.isAvailable).toHaveBeenCalledWith('user-with-exa');
    expect(list.map((tool) => tool.name)).toEqual([
      'sample_safe',
      'sample_asked',
      'web_search',
      'web_fetch',
    ]);
    expect(list.find((tool) => tool.name === 'web_search')).toMatchObject({
      name: 'web_search',
      alias: 'web-search',
      label: 'Search the web',
      summary: 'Searches the web and recent news and returns cited excerpts.',
      reach: 'contained',
      origin: 'builtin',
    });
    expect(list.find((tool) => tool.name === 'web_fetch')).toMatchObject({
      name: 'web_fetch',
      alias: 'read-url',
      label: 'Read web pages',
      summary: 'Reads clean text from one or more web URLs without opening the browser.',
      reach: 'contained',
      origin: 'builtin',
    });
  });

  it('omits web_search and web_fetch when WebSearchService.isAvailable returns false or is absent', async () => {
    const unavailable = {
      isAvailable: vi.fn().mockResolvedValue(false),
    } as unknown as WebSearchService;
    const listUnavailable = await new ToolsController(registryWith(), unavailable).list({
      userId: 'user-no-exa',
    });
    expect(listUnavailable.map((tool) => tool.name)).toEqual(['sample_safe', 'sample_asked']);

    const listNoService = await new ToolsController(registryWith()).list({
      userId: 'user-no-service',
    });
    expect(listNoService.map((tool) => tool.name)).toEqual(['sample_safe', 'sample_asked']);
  });
  it('appends send_voice_note when VoiceService.configured returns true and omits it when false', async () => {
    const configured = {
      configured: vi.fn().mockResolvedValue(true),
    } as unknown as VoiceService;
    const listWithVoice = await new ToolsController(registryWith(), undefined, configured).list({
      userId: 'user-with-voice',
    });
    expect(configured.configured).toHaveBeenCalledWith('user-with-voice');
    expect(listWithVoice.find((tool) => tool.name === 'send_voice_note')).toMatchObject({
      name: 'send_voice_note',
      alias: 'voice-note',
      label: 'Send a voice note',
      reach: 'contained',
      origin: 'builtin',
    });

    const unconfigured = {
      configured: vi.fn().mockResolvedValue(false),
    } as unknown as VoiceService;
    const listWithoutVoice = await new ToolsController(
      registryWith(),
      undefined,
      unconfigured,
    ).list({ userId: 'user-no-voice' });
    expect(listWithoutVoice.find((tool) => tool.name === 'send_voice_note')).toBeUndefined();
  });
});
