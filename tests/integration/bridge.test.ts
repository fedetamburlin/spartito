import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBridge,
  type BridgeHandlers,
  type BridgeSongPatch,
  type BridgeState
} from '../../src/core/bridge';
import { defaultSettings } from '../../src/core/settings';

/**
 * The bridge only talks to the browser WebSocket API, so a small fake is
 * enough to cover the protocol without network or timers.
 */

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  /* --- helpers used by the tests --- */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  message(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  raw(data: string): void {
    this.onmessage?.({ data });
  }

  sentJson(): unknown[] {
    return this.sent.map((item) => JSON.parse(item));
  }
}

interface Harness {
  bridge: ReturnType<typeof createBridge>;
  socket: () => FakeWebSocket;
  state: BridgeState;
  calls: { updateSong: BridgeSongPatch[]; openSong: string[] };
}

function setup(overrides: Partial<BridgeHandlers> = {}): Harness {
  const state: BridgeState = {
    id: 'song-1',
    title: 'Test',
    source: '{title: Test}\n[Am]hello',
    settings: defaultSettings()
  };
  const calls = { updateSong: [] as BridgeSongPatch[], openSong: [] as string[] };
  const handlers: BridgeHandlers = {
    getState: () => state,
    updateSong: (patch) => {
      calls.updateSong.push(patch);
      if (patch.source !== undefined) state.source = patch.source;
      if (patch.settings) state.settings = { ...state.settings, ...patch.settings };
      return state;
    },
    listSongs: () => [{ id: state.id, title: state.title, updatedAt: 1 }],
    openSong: (id) => {
      calls.openSong.push(id);
      if (id !== state.id) throw new Error(`Song not found: ${id}`);
      return state;
    },
    ...overrides
  };
  return {
    bridge: createBridge(handlers),
    socket: () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1],
    state,
    calls
  };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('bridge connection lifecycle', () => {
  it('reports connecting, then sends hello when the socket opens', () => {
    const { bridge, socket } = setup();
    expect(bridge.status()).toBe('disconnected');

    bridge.connect();
    expect(bridge.status()).toBe('connecting');
    expect(socket().url).toBe('ws://127.0.0.1:7331/bridge');

    socket().open();
    expect(socket().sentJson()).toEqual([{ type: 'hello', app: 'spartito-web', version: 1 }]);
  });

  it('becomes connected on welcome and pushes the current state', () => {
    const { bridge, socket, state } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'welcome' });

    expect(bridge.status()).toBe('connected');
    expect(socket().sentJson().at(-1)).toEqual({ type: 'state', ...state });
  });

  it('reports failed when the socket closes before welcome', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().close();
    expect(bridge.status()).toBe('failed');
  });

  it('reports disconnected when the socket closes after welcome', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'welcome' });
    socket().close();
    expect(bridge.status()).toBe('disconnected');
  });

  it('closes the socket and reports disconnected on disconnect()', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'welcome' });

    bridge.disconnect();
    expect(socket().readyState).toBe(FakeWebSocket.CLOSED);
    expect(bridge.status()).toBe('disconnected');
  });

  it('does not open a second socket while one is active', () => {
    const { bridge } = setup();
    bridge.connect();
    bridge.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});

describe('bridge protocol', () => {
  it('answers ping with pong', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'ping' });
    expect(socket().sentJson().at(-1)).toEqual({ type: 'pong' });
  });

  it('answers get_state with the current document and settings', () => {
    const { bridge, socket, state } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'request', id: 'r1', method: 'get_state' });

    expect(socket().sentJson().at(-1)).toEqual({
      type: 'response',
      id: 'r1',
      ok: true,
      result: state,
      error: undefined
    });
  });

  it('applies update_song and returns the updated state', () => {
    const { bridge, socket, calls, state } = setup();
    bridge.connect();
    socket().open();
    socket().message({
      type: 'request',
      id: 'r2',
      method: 'update_song',
      params: { source: '[C]new', settings: { textPt: 13 } }
    });

    expect(calls.updateSong).toEqual([{ source: '[C]new', settings: { textPt: 13 } }]);
    expect(state.source).toBe('[C]new');
    expect(state.settings.textPt).toBe(13);
    expect(socket().sentJson().at(-1)).toMatchObject({
      type: 'response',
      id: 'r2',
      ok: true,
      result: { id: 'song-1', source: '[C]new' }
    });
  });

  it('lists and opens library songs', () => {
    const { bridge, socket, calls } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'request', id: 'r3', method: 'list_songs' });
    expect(socket().sentJson().at(-1)).toMatchObject({
      type: 'response',
      id: 'r3',
      ok: true,
      result: [{ id: 'song-1', title: 'Test', updatedAt: 1 }]
    });

    socket().message({
      type: 'request',
      id: 'r4',
      method: 'open_song',
      params: { id: 'song-1' }
    });
    expect(calls.openSong).toEqual(['song-1']);
    expect(socket().sentJson().at(-1)).toMatchObject({
      type: 'response',
      id: 'r4',
      ok: true,
      result: { id: 'song-1' }
    });
  });

  it('rejects unknown methods', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'request', id: 'r4', method: 'nope' });

    expect(socket().sentJson().at(-1)).toMatchObject({
      type: 'response',
      id: 'r4',
      ok: false,
      error: 'Unknown method: nope'
    });
  });

  it('turns handler exceptions into error responses', () => {
    const { bridge, socket } = setup({
      openSong: () => {
        throw new Error('broken song');
      }
    });
    bridge.connect();
    socket().open();
    socket().message({ type: 'request', id: 'r5', method: 'open_song', params: { id: 'x' } });

    expect(socket().sentJson().at(-1)).toMatchObject({
      type: 'response',
      id: 'r5',
      ok: false,
      error: 'broken song'
    });
  });

  it('ignores malformed JSON without changing the status', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().open();
    socket().message({ type: 'welcome' });
    const before = socket().sent.length;

    socket().raw('not json');

    expect(socket().sent).toHaveLength(before);
    expect(bridge.status()).toBe('connected');
  });

  it('ignores requests without an id or method', () => {
    const { bridge, socket } = setup();
    bridge.connect();
    socket().open();
    const before = socket().sent.length;
    socket().message({ type: 'request', method: 'get_state' });
    socket().message({ type: 'request', id: 'x' });
    expect(socket().sent).toHaveLength(before);
  });

  it('sends state only while the socket is open', () => {
    const { bridge, socket, state } = setup();
    bridge.connect();
    const before = socket().sent.length;
    bridge.sendState(state);
    expect(socket().sent).toHaveLength(before);

    socket().open();
    bridge.sendState(state);
    expect(socket().sentJson().at(-1)).toEqual({ type: 'state', ...state });
  });
});

describe('bridge status listeners', () => {
  it('calls the listener immediately with the current status', () => {
    const { bridge } = setup();
    const seen: string[] = [];
    bridge.onStatus((status) => seen.push(status));
    expect(seen).toEqual(['disconnected']);
  });

  it('notifies every status change and stops after unsubscribe', () => {
    const { bridge, socket } = setup();
    const seen: string[] = [];
    const unsubscribe = bridge.onStatus((status) => seen.push(status));

    bridge.connect();
    socket().open();
    socket().message({ type: 'welcome' });
    expect(seen).toEqual(['disconnected', 'connecting', 'connected']);

    unsubscribe();
    bridge.disconnect();
    expect(seen).toHaveLength(3);
  });
});
