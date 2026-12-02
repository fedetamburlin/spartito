import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { sanitizeSettings, type SongSettings } from '../../../src/core/settings';
import { APP_NOT_CONNECTED, type AppBridge, type AppState, type SongPatch } from '../src/deps';
import { outputPathFor } from '../src/pdf/render';
import { encodeDocument, renderUrl } from '../src/pdf/url';
import { createServer } from '../src/server';

const BASE_STATE = (): AppState => ({
  id: 'song-1',
  title: 'Test Song',
  source: '{title: Test Song}\n[Am]Hello [F]world\n',
  settings: sanitizeSettings()
});

class FakeBridge implements AppBridge {
  lastPatch: SongPatch | undefined;

  constructor(
    public state: AppState = BASE_STATE(),
    public connected = true
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  getState(): AppState {
    if (!this.connected) throw new Error(APP_NOT_CONNECTED);
    return this.state;
  }

  async updateSong(patch: SongPatch): Promise<AppState> {
    this.lastPatch = patch;
    this.state = {
      ...this.state,
      source: patch.source ?? this.state.source,
      settings: patch.settings
        ? sanitizeSettings({ ...this.state.settings, ...patch.settings })
        : this.state.settings
    };
    return this.state;
  }

  async listSongs() {
    return [{ id: this.state.id, title: this.state.title, updatedAt: 1 }];
  }

  async openSong(id: string): Promise<AppState> {
    if (id !== this.state.id) throw new Error(`Song not found: ${id}`);
    return this.state;
  }
}

async function connectClient(bridge: AppBridge) {
  const server = createServer({
    bridge,
    appUrl: 'https://app.test',
    outDir: '/tmp/out',
    version: 'test'
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content;
  return content?.[0]?.text ?? '';
}

function structuredOf(result: unknown): Record<string, unknown> {
  return ((result as { structuredContent?: Record<string, unknown> }).structuredContent ??
    {}) as Record<string, unknown>;
}

describe('MCP tools', () => {
  it('exposes the five song tools', async () => {
    const { client, server } = await connectClient(new FakeBridge());
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      'export_pdf',
      'get_song',
      'list_songs',
      'open_song',
      'update_song'
    ]);
    await client.close();
    await server.close();
  });

  it('get_song returns state and revision without the parsed document by default', async () => {
    const { client, server } = await connectClient(new FakeBridge());
    const result = await client.callTool({ name: 'get_song', arguments: {} });
    const payload = JSON.parse(textOf(result));
    expect(payload.id).toBe('song-1');
    expect(payload.title).toBe('Test Song');
    expect(payload.source).toContain('[Am]Hello');
    expect(payload.settings.fontId).toBe('inter');
    expect(payload.revision).toMatch(/^[0-9a-f]{16}$/);
    expect(payload.document).toBeUndefined();
    expect(structuredOf(result).revision).toBe(payload.revision);
    await client.close();
    await server.close();
  });

  it('get_song can include the parsed document', async () => {
    const { client, server } = await connectClient(new FakeBridge());
    const result = await client.callTool({
      name: 'get_song',
      arguments: { includeDocument: true }
    });
    const payload = JSON.parse(textOf(result));
    expect(payload.document.title).toBe('Test Song');
    await client.close();
    await server.close();
  });

  it('update_song replaces source and settings and returns a new revision', async () => {
    const bridge = new FakeBridge();
    const { client, server } = await connectClient(bridge);
    const before = await client.callTool({ name: 'get_song', arguments: {} });
    const beforeRevision = structuredOf(before).revision;
    const result = await client.callTool({
      name: 'update_song',
      arguments: {
        source: '{title: Other}\n[G]Hi\n',
        settings: { columns: 2, textPt: 999 },
        expectedRevision: beforeRevision
      }
    });
    const payload = structuredOf(result);
    expect(payload.source).toBe('{title: Other}\n[G]Hi\n');
    expect(payload.revision).not.toBe(beforeRevision);
    expect((payload.settings as SongSettings).columns).toBe(2);
    expect((payload.settings as SongSettings).textPt).toBe(14);
    expect(bridge.lastPatch).toMatchObject({ source: '{title: Other}\n[G]Hi\n' });
    await client.close();
    await server.close();
  });

  it('update_song rejects a stale revision', async () => {
    const { client, server } = await connectClient(new FakeBridge());
    const result = await client.callTool({
      name: 'update_song',
      arguments: { source: '{title: Other}\n', expectedRevision: 'stale' }
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Revision mismatch');
    await client.close();
    await server.close();
  });

  it('list_songs returns library entries', async () => {
    const { client, server } = await connectClient(new FakeBridge());
    const result = await client.callTool({ name: 'list_songs', arguments: {} });
    expect(structuredOf(result)).toEqual({
      songs: [{ id: 'song-1', title: 'Test Song', updatedAt: 1 }]
    });
    await client.close();
    await server.close();
  });

  it('open_song returns the opened state', async () => {
    const { client, server } = await connectClient(new FakeBridge());
    const result = await client.callTool({ name: 'open_song', arguments: { id: 'song-1' } });
    const payload = structuredOf(result);
    expect(payload.id).toBe('song-1');
    expect(payload.revision).toMatch(/^[0-9a-f]{16}$/);
    await client.close();
    await server.close();
  });

  it('explains that the app must be connected', async () => {
    const { client, server } = await connectClient(new FakeBridge(BASE_STATE(), false));
    const result = await client.callTool({ name: 'get_song', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not connected');
    await client.close();
    await server.close();
  });
});

describe('pdf helpers', () => {
  it('builds a #doc= url from source and settings', () => {
    const state: AppState = {
      ...BASE_STATE(),
      source: '{title: Song}\n[Am]Text\n',
      settings: sanitizeSettings({ columns: 2 })
    };
    const url = renderUrl('https://app.test/', state);
    expect(url.startsWith('https://app.test/#doc=')).toBe(true);
    const decoded = JSON.parse(Buffer.from(url.split('#doc=')[1], 'base64url').toString('utf8'));
    expect(decoded.source).toBe(state.source);
    expect(decoded.settings.columns).toBe(2);
    expect(decoded.id).toBeUndefined();
    expect(encodeDocument(state)).not.toContain('+');
  });

  it('resolves the output path from the song title', () => {
    const output = outputPathFor('/tmp/out', '{title: Perché È Così}\n');
    expect(output).toBe('/tmp/out/perche-e-cosi.pdf');
  });

  it('honors an explicit output path inside the output dir', () => {
    expect(outputPathFor('/tmp/out', '{title: X}\n', 'custom.pdf')).toBe('/tmp/out/custom.pdf');
  });

  it('rejects an explicit output path outside the output dir', () => {
    expect(() => outputPathFor('/tmp/out', '{title: X}\n', '/tmp/custom.pdf')).toThrow('/tmp/out');
    expect(() => outputPathFor('/tmp/out', '{title: X}\n', '../escape.pdf')).toThrow('/tmp/out');
  });
});
