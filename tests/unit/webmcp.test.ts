import { describe, expect, mock, test } from 'bun:test';
import { webmcpCall, webmcpList, webmcpStatus } from '../../src/webmcp/client.ts';
import type { WebMCPToolDescriptor } from '../../src/webmcp/types.ts';

/**
 * Runs the generated page scripts against a fake `document.modelContext`.
 *
 * @param toolLists - result of each successive getTools() call; the last one repeats
 */
function fakePage(toolLists: WebMCPToolDescriptor[][] | null, secureContext = true) {
  const executeTool = mock(async (tool: WebMCPToolDescriptor, _input: unknown, _init: unknown) =>
    JSON.stringify(`ran ${tool.name}`)
  );
  let listing = 0;
  const getTools = mock(
    async (_options?: unknown) => toolLists?.[Math.min(listing++, toolLists.length - 1)]
  );
  const modelContext = toolLists && {
    getTools,
    executeTool,
  };
  const evaluate = async (script: string) =>
    new Function('document', 'navigator', 'window', 'location', `return ${script}`)(
      { modelContext },
      {},
      { isSecureContext: secureContext, originAgentCluster: true, crossOriginIsolated: false },
      { href: 'https://example.com/' }
    );
  return { page: { evaluate } as never, getTools, executeTool };
}

const lookup = {
  name: 'lookup',
  origin: 'https://example.com',
  annotations: { readOnlyHint: true },
};
const mutatingLookup = { ...lookup, annotations: { readOnlyHint: false } };

describe('WebMCP client', () => {
  test('reports whether the page exposes a model context, and why not', async () => {
    const supported = { available: true, url: 'https://example.com/', secureContext: true };
    await expect(webmcpStatus(fakePage([[]]).page)).resolves.toMatchObject(supported);
    await expect(webmcpStatus(fakePage(null).page)).resolves.toMatchObject({
      available: false,
      reason: expect.stringContaining('modelContext is unavailable'),
    });
    await expect(webmcpStatus(fakePage(null, false).page)).resolves.toMatchObject({
      available: false,
      secureContext: false,
      reason: expect.stringContaining('secure context'),
    });

    // Listing with explicit origins uses its own page script.
    const origins = ['https://a.example'];
    const listed = fakePage([[lookup]]);
    await expect(webmcpList(listed.page, origins)).resolves.toMatchObject({
      status: supported,
      tools: [lookup],
    });
    expect(listed.getTools.mock.calls).toEqual([[{ fromOrigins: origins }]]);
    await expect(webmcpList(fakePage(null).page, origins)).resolves.toMatchObject({
      status: { available: false },
      tools: [],
    });
  });

  test('refuses a mutating tool without acknowledgement', async () => {
    const { page, executeTool } = fakePage([[mutatingLookup]]);
    await expect(webmcpCall(page, 'lookup', { id: 1 })).rejects.toThrow('--confirm-mutation');
    expect(executeTool).not.toHaveBeenCalled();
  });

  test('refuses a tool that stops being read-only between listing and calling', async () => {
    const changed = fakePage([[lookup], [mutatingLookup]]);
    await expect(webmcpCall(changed.page, 'lookup', { id: 1 })).rejects.toThrow(
      'changed and is not marked read-only'
    );
    expect(changed.executeTool).not.toHaveBeenCalled();

    const acknowledged = fakePage([[lookup], [mutatingLookup]]);
    await expect(
      webmcpCall(acknowledged.page, 'lookup', { id: 1 }, { allowMutation: true })
    ).resolves.toMatchObject({ result: 'ran lookup' });
  });

  test('executes a read-only tool with the serialized input', async () => {
    const { page, executeTool } = fakePage([[lookup]]);
    await expect(webmcpCall(page, 'lookup', { id: 1 })).resolves.toMatchObject({
      result: 'ran lookup',
      tool: lookup,
    });
    expect(executeTool.mock.calls.map(([tool, input]) => [tool, input])).toEqual([
      [lookup, '{"id":1}'],
    ]);
  });

  test('requires an exact origin when names are ambiguous', async () => {
    const { page, getTools, executeTool } = fakePage([
      [
        // Mutating, so picking it by mistake is refused.
        { ...mutatingLookup, origin: 'https://a.example' },
        { ...lookup, origin: 'https://b.example' },
      ],
    ]);
    const fromOrigins = ['https://a.example', 'https://b.example'];
    await expect(webmcpCall(page, 'lookup', {}, { fromOrigins })).rejects.toThrow('--origin');
    expect(executeTool).not.toHaveBeenCalled();

    await expect(
      webmcpCall(page, 'lookup', {}, { fromOrigins, origin: 'https://b.example' })
    ).resolves.toMatchObject({ tool: { origin: 'https://b.example' } });
    expect(executeTool.mock.calls.map(([tool]) => tool.origin)).toEqual(['https://b.example']);
    // One discovery for the refused call, then listing and re-listing for the accepted one.
    expect(getTools.mock.calls).toEqual([[{ fromOrigins }], [{ fromOrigins }], [{ fromOrigins }]]);
  });

  test('rejects non-object inputs before execution', async () => {
    const { page, executeTool } = fakePage([[lookup]]);
    await expect(webmcpCall(page, 'lookup', 'bad')).rejects.toThrow('JSON object');
    expect(executeTool).not.toHaveBeenCalled();
  });
});
