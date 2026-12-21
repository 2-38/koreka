import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, ServerMessage } from '../types';

// --- Mocks for Cloudflare runtime ---

class MockWebSocket {
  sent: string[] = [];
  readyState = 1;
  private _attachment: unknown = null;

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  serializeAttachment(data: unknown) {
    this._attachment = structuredClone(data);
  }

  deserializeAttachment() {
    return this._attachment;
  }

  getSent(): ServerMessage[] {
    return this.sent.map(s => JSON.parse(s));
  }

  getLastSent(): ServerMessage {
    return JSON.parse(this.sent[this.sent.length - 1]);
  }

  clearSent() {
    this.sent = [];
  }
}

class MockWebSocketPair {
  0: MockWebSocket;
  1: MockWebSocket;

  constructor() {
    this[0] = new MockWebSocket();
    this[1] = new MockWebSocket();
  }
}

Object.assign(globalThis, {
  WebSocket: MockWebSocket,
  WebSocketPair: MockWebSocketPair,
  DurableObject: class {},
});

let uuidCounter = 0;
vi.stubGlobal('crypto', {
  ...globalThis.crypto,
  randomUUID: () => {
    uuidCounter += 1;
    return `${String(uuidCounter).padStart(8, '0')}-0000-0000-0000-000000000000`;
  },
});

const { RoomDurableObject } = await import('../durable-objects/room');
const { default: app } = await import('../index');

function makeCards(count: number, category = 'adventure'): Card[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `card-${i + 1}`,
    text: `テストカード${i + 1}`,
    category: category as Card['category'],
    generated: false,
  }));
}

class MockPreparedStatement {
  private params: (string | number)[] = [];

  constructor(
    private readonly query: string,
    private readonly cards: Card[],
    private readonly inserts: Array<{ query: string; params: (string | number)[] }>,
    private readonly rooms: Array<{ id: string; code: string }>,
  ) {}

  bind(...params: (string | number)[]) {
    this.params = params;
    return this;
  }

  async first<T>() {
    if (this.query.includes('SELECT id FROM rooms WHERE code')) {
      const code = this.params[0] as string;
      const room = this.rooms.find(r => r.code === code);
      return room ? { id: room.id } as T : null;
    }
    if (this.query.includes('COUNT(*)')) {
      return { total: this.cards.length } as T;
    }
    return null;
  }

  async all<T>() {
    if (this.query.includes('FROM cards')) {
      return { results: this.cards as T[] };
    }
    if (this.query.includes('FROM rooms r')) {
      return { results: [] as T[] };
    }
    return { results: [] as T[] };
  }

  async run() {
    this.inserts.push({ query: this.query, params: this.params });
    return { success: true, meta: { changes: 1 } };
  }
}

class MockD1Database {
  readonly inserts: Array<{ query: string; params: (string | number)[] }> = [];
  readonly rooms: Array<{ id: string; code: string }> = [];

  constructor(private readonly cards: Card[]) {}

  prepare(query: string) {
    return new MockPreparedStatement(query, this.cards, this.inserts, this.rooms);
  }

  batch(stmts: MockPreparedStatement[]) {
    return Promise.all(stmts.map(s => s.run()));
  }
}

class MockRoomNamespace {
  private readonly rooms = new Map<string, InstanceType<typeof RoomDurableObject>>();

  idFromName(code: string) {
    return {
      code,
      toString: () => `room-${code}`,
    };
  }

  get(id: { code: string }) {
    let room = this.rooms.get(id.code);
    if (!room) {
      const store = new Map<string, unknown>();
      const acceptedWs: MockWebSocket[] = [];
      room = new RoomDurableObject({
        acceptWebSocket: vi.fn((ws: MockWebSocket) => { acceptedWs.push(ws); }),
        getWebSockets: vi.fn(() => acceptedWs.filter(ws => ws.readyState === 1)),
        storage: {
          get: vi.fn(async (key: string) => store.get(key)),
          put: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
          delete: vi.fn(async (key: string) => store.delete(key)),
          setAlarm: vi.fn(async () => {}),
        },
      } as unknown as DurableObjectState, {});
      this.rooms.set(id.code, room);
    }
    return {
      fetch: (request: Request) => room.fetch(request),
    };
  }
}

function makeEnv(db: MockD1Database) {
  return {
    DB: db as unknown as D1Database,
    GEMINI_API_KEY: 'test-key',
    ADMIN_PASSWORD: 'test-password',
    ROOM: new MockRoomNamespace() as unknown as DurableObjectNamespace,
  };
}

describe('input validation', () => {
  let db: MockD1Database;

  beforeEach(() => {
    uuidCounter = 0;
    db = new MockD1Database(makeCards(40));
  });

  describe('card generation input validation', () => {
    let fakeNow = 1_800_000_000_000;
    let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

    beforeEach(() => {
      vi.useFakeTimers();
      fakeNow += 120_000;
      vi.setSystemTime(fakeNow);
    });

    afterEach(() => {
      fetchSpy?.mockRestore();
      fetchSpy = null;
      vi.useRealTimers();
    });

    function mockGeminiResponse(text: string, status = 200) {
      fetchSpy?.mockRestore();
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text }] } }],
          }),
          { status, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      return fetchSpy;
    }

    it('count is clamped to maximum of 10, parses fenced JSON, truncates text, and normalizes unknown categories', async () => {
      const longText = 'あ'.repeat(120);
      const generated = [
        { text: longText, category: 'unknown_category' },
        ...Array.from({ length: 14 }, (_, i) => ({ text: `お題${i + 1}`, category: 'food' })),
      ];
      const fetchMock = mockGeminiResponse(`\`\`\`json\n${JSON.stringify(generated)}\n\`\`\``);
      const env = makeEnv(db);

      const res = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 100, context: { time: '夜', mood: '盛り上がりたい', playerCount: 4 } }),
      }, env);

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toContain('generativelanguage.googleapis.com');
      expect(String(init.body)).toContain('10枚のカードを生成してください。');

      const body = await res.json() as { cards: Card[] };
      expect(body.cards).toHaveLength(10);
      expect(body.cards[0]).toMatchObject({
        text: 'あ'.repeat(100),
        category: 'random',
        generated: true,
      });
      expect(body.cards[1]).toMatchObject({
        text: 'お題1',
        category: 'food',
        generated: true,
      });
      expect(db.inserts.filter(i => i.query.includes('INSERT INTO cards'))).toHaveLength(10);
    });

    it('context fields are optional and non-positive count clamps to 1', async () => {
      const generated = [
        { text: '公園を散歩する', category: 'chill' },
        { text: '余分なカード', category: 'adventure' },
      ];
      const fetchMock = mockGeminiResponse(JSON.stringify(generated));
      const env = makeEnv(db);

      const res = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 0 }),
      }, env);

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(init.body)).toContain('1枚のカードを生成してください。');

      const body = await res.json() as { cards: Card[] };
      expect(body.cards).toHaveLength(1);
      expect(body.cards[0]).toMatchObject({ text: '公園を散歩する', category: 'chill', generated: true });
    });

    it('returns 500 without calling fetch when GEMINI_API_KEY is not configured', async () => {
      fetchSpy = vi.spyOn(globalThis, 'fetch');
      const env = { ...makeEnv(db), GEMINI_API_KEY: '' };

      const res = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      }, env);

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'gemini_api_key_not_configured' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('returns 502 on upstream HTTP failure and malformed JSON payloads', async () => {
      const env = makeEnv(db);
      mockGeminiResponse('upstream unavailable', 503);
      const upstreamErr = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      }, env);
      expect(upstreamErr.status).toBe(502);
      expect(await upstreamErr.json()).toEqual({ error: 'gemini_api_error' });

      mockGeminiResponse('no json array here', 200);
      const noArrayErr = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      }, env);
      expect(noArrayErr.status).toBe(502);
      expect(await noArrayErr.json()).toEqual({ error: 'invalid_gemini_response' });

      mockGeminiResponse('[{invalid json}]', 200);
      const badJsonErr = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      }, env);
      expect(badJsonErr.status).toBe(502);
      expect(await badJsonErr.json()).toEqual({ error: 'invalid_gemini_response' });
    });

    it('enforces the 3 calls per minute rate limit and recovers after 60 seconds', async () => {
      const fetchMock = mockGeminiResponse(JSON.stringify([{ text: 'テスト', category: 'random' }]));
      const env = makeEnv(db);

      for (let i = 0; i < 3; i++) {
        const res = await app.request('http://example.com/api/cards/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ count: 1 }),
        }, env);
        expect(res.status).toBe(200);
      }

      const limited = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      }, env);
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: 'rate_limit_exceeded' });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      vi.advanceTimersByTime(60_000);
      const recovered = await app.request('http://example.com/api/cards/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      }, env);
      expect(recovered.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
  });

  describe('deck creation validation', () => {
    it('name is required', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cards: ['test'] }),
      }, env);
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('name and cards required');
    });

    it('cards array is required', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'test deck' }),
      }, env);
      expect(res.status).toBe(400);
    });

    it('cards array cannot be empty', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'test deck', cards: [] }),
      }, env);
      expect(res.status).toBe(400);
    });

    it('cards are limited to 50', async () => {
      const env = makeEnv(db);
      const manyCards = Array.from({ length: 60 }, (_, i) => `card-${i}`);
      const res = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'test deck', cards: manyCards }),
      }, env);
      expect(res.status).toBe(201);
      const body = await res.json() as { cardCount: number };
      expect(body.cardCount).toBeLessThanOrEqual(50);
    });

    it('creates a valid deck with proper data', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'My Deck', cards: ['海に行く', 'カラオケ', 'ラーメン食べる'] }),
      }, env);
      expect(res.status).toBe(201);
      const body = await res.json() as { id: string; name: string; cardCount: number };
      expect(typeof body.id).toBe('string');
      expect(body.name).toBe('My Deck');
      expect(body.cardCount).toBe(3);
    });
  });

  describe('room creation with categories filter', () => {
    it('creates room with category filter', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostName: 'Host',
          settings: { categories: ['adventure', 'food'] },
        }),
      }, env);
      expect(res.status).toBe(201);
      const body = await res.json() as { code: string };
      expect(typeof body.code).toBe('string');
    });

    it('creates room with custom cards', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostName: 'Host',
          settings: { customCards: ['海に行く', 'カラオケ'] },
        }),
      }, env);
      expect(res.status).toBe(201);
    });
  });

  describe('memory creation validation', () => {
    it('comment is required', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms/1234/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }, env);
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('comment_required');
    });

    it('empty comment is rejected', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms/1234/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: '   ' }),
      }, env);
      expect(res.status).toBe(400);
    });

    it('returns 404 for nonexistent room', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms/9999/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: 'Great memory!' }),
      }, env);
      expect(res.status).toBe(404);
    });
  });

  describe('room_not_found for uninitialized rooms', () => {
    it('joining an uninitialized room sends room_not_found error', async () => {
      const store = new Map<string, unknown>();
      const acceptedWs: MockWebSocket[] = [];
      const state = {
        acceptWebSocket: vi.fn((ws: MockWebSocket) => { acceptedWs.push(ws); }),
        getWebSockets: vi.fn(() => acceptedWs.filter(ws => ws.readyState === 1)),
        storage: {
          get: vi.fn(async (key: string) => store.get(key)),
          put: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
          delete: vi.fn(async (key: string) => store.delete(key)),
          setAlarm: vi.fn(async () => {}),
        },
      } as unknown as DurableObjectState;

      const room = new RoomDurableObject(state, {});
      const ws = new MockWebSocket();

      // Try to join without ever initializing the room
      await room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: 'join', name: 'Alice' }));

      const msgs = ws.getSent();
      const error = msgs.find(m => m.type === 'error');
      expect(error).toBeDefined();
      if (error?.type === 'error') {
        expect(error.message).toBe('room_not_found');
      }
    });
  });
});
