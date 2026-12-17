import { beforeEach, describe, expect, it, vi } from 'vitest';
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

function makeCards(count: number): Card[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `card-${i + 1}`,
    text: `テストカード${i + 1}`,
    category: 'adventure' as const,
    generated: false,
  }));
}

class MockPreparedStatement {
  private params: (string | number)[] = [];

  constructor(
    private readonly query: string,
    private readonly cards: Card[],
    private readonly inserts: Array<{ query: string; params: (string | number)[] }>,
    private readonly rooms: Array<{ id: string; code: string; result_card_id?: string }>,
    private readonly memories: Array<{ id: string; room_id: string; comment: string }>,
    private readonly insertFailCodes: Set<string> = new Set(),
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
    if (this.query.includes('FROM cards') && this.query.includes('GROUP BY category')) {
      const catCounts = new Map<string, number>();
      for (const card of this.cards) {
        catCounts.set(card.category, (catCounts.get(card.category) || 0) + 1);
      }
      const results = Array.from(catCounts.entries()).map(([category, count]) => ({
        category,
        count,
      }));
      return { results: results as T[] };
    }
    if (this.query.includes('FROM cards')) {
      return { results: this.cards as T[] };
    }
    if (this.query.includes('FROM rooms r') && this.query.includes('JOIN cards c')) {
      return { results: [] as T[] };
    }
    if (this.query.includes('FROM memories')) {
      return { results: this.memories as T[] };
    }
    return { results: [] as T[] };
  }

  async run() {
    // 同時作成の競合を再現: 対象コードのINSERTはUNIQUE制約違反で失敗する
    if (this.query.includes('INSERT INTO rooms') && this.insertFailCodes.has(this.params[1] as string)) {
      throw new Error('UNIQUE constraint failed: rooms.code');
    }
    this.inserts.push({ query: this.query, params: this.params });
    return { success: true, meta: { changes: 1 } };
  }
}

class MockD1Database {
  readonly inserts: Array<{ query: string; params: (string | number)[] }> = [];
  readonly rooms: Array<{ id: string; code: string; result_card_id?: string }> = [];
  readonly memories: Array<{ id: string; room_id: string; comment: string }> = [];
  readonly insertFailCodes = new Set<string>();

  constructor(private readonly cards: Card[]) {}

  prepare(query: string) {
    return new MockPreparedStatement(query, this.cards, this.inserts, this.rooms, this.memories, this.insertFailCodes);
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

describe('API endpoints', () => {
  let db: MockD1Database;

  beforeEach(() => {
    uuidCounter = 0;
    db = new MockD1Database(makeCards(40));
  });

  describe('GET /api/cards/categories', () => {
    it('returns categories with counts', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/cards/categories', {}, env);
      expect(res.status).toBe(200);
      const body = await res.json() as { categories: Array<{ id: string; count: number }> };
      expect(body.categories).toBeDefined();
      expect(Array.isArray(body.categories)).toBe(true);
    });
  });

  describe('GET /api/cards/count', () => {
    it('returns total card count', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/cards/count', {}, env);
      expect(res.status).toBe(200);
      const body = await res.json() as { total: number };
      expect(typeof body.total).toBe('number');
    });
  });

  describe('GET /api/cards/sample', () => {
    it('returns cards array', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/cards/sample', {}, env);
      expect(res.status).toBe(200);
      const body = await res.json() as { cards: Card[]; count: number };
      expect(Array.isArray(body.cards)).toBe(true);
      expect(typeof body.count).toBe('number');
    });
  });

  describe('GET /api/cards/popular', () => {
    it('returns cards array', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/cards/popular', {}, env);
      expect(res.status).toBe(200);
      const body = await res.json() as { cards: unknown[]; count: number };
      expect(Array.isArray(body.cards)).toBe(true);
      expect(typeof body.count).toBe('number');
    });
  });

  describe('POST /api/rooms', () => {
    it('requires hostName', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }, env);
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('hostName required');
    });

    it.each([
      ['http://localhost:8787', 'ws://localhost:8787'],
      ['https://example.com', 'wss://example.com'],
    ])('returns a clean WebSocket URL for %s even with a query string', async (origin, wsOrigin) => {
      const res = await app.request(`${origin}/api/rooms?source=invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host' }),
      }, makeEnv(db));

      expect(res.status).toBe(201);
      const { code, wsUrl } = await res.json() as { code: string; wsUrl: string };
      expect(wsUrl).toBe(`${wsOrigin}/api/rooms/${code}/ws`);
    });

    it('creates room and returns code and roomId', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host' }),
      }, env);
      expect(res.status).toBe(201);
      const body = await res.json() as { code: string; roomId: string };
      expect(typeof body.code).toBe('string');
      expect(body.code).toMatch(/^\d{4}$/);
      expect(typeof body.roomId).toBe('string');
    });

    it('ルームコードが衝突したら別のコードで再試行する', async () => {
      const env = makeEnv(db);
      // 最初の乱数で生成される '5500' が既存ルームと衝突する状態を作る
      db.rooms.push({ id: 'room-5500', code: '5500' });
      const rand = vi.spyOn(Math, 'random');
      rand.mockReturnValueOnce(0.5); // Math.floor(1000 + 0.5 * 9000) = 5500（衝突）
      rand.mockReturnValue(0.25);    // Math.floor(1000 + 0.25 * 9000) = 3250（空き）

      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host' }),
      }, env);
      rand.mockRestore();

      expect(res.status).toBe(201);
      const body = await res.json() as { code: string };
      expect(body.code).not.toBe('5500');
      expect(body.code).toMatch(/^\d{4}$/);
    });

    it('コード衝突が解消できない場合は503を返す（500にはしない）', async () => {
      const env = makeEnv(db);
      db.rooms.push({ id: 'room-5500', code: '5500' });
      const rand = vi.spyOn(Math, 'random').mockReturnValue(0.5); // 常に5500で衝突

      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host' }),
      }, env);
      rand.mockRestore();

      expect(res.status).toBe(503);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('room_creation_failed');
    });

    it('INSERT時にUNIQUE競合しても別コードで再試行する（同時作成の競合）', async () => {
      const env = makeEnv(db);
      const rand = vi.spyOn(Math, 'random');
      rand.mockReturnValueOnce(0.5); // 5500 → INSERTでUNIQUE違反をシミュレート
      rand.mockReturnValue(0.25);    // 3250 → 成功
      db.insertFailCodes.add('5500');

      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host' }),
      }, env);
      rand.mockRestore();

      expect(res.status).toBe(201);
      const body = await res.json() as { code: string };
      expect(body.code).toBe('3250');
    });

    it('カードが1枚も用意できない場合は400を返す', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host', settings: { customCards: ['   ', ''] } }),
      }, env);
      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('no_cards_available');
    });

    it('caps custom cards at 50, trims blanks, truncates text at 100 chars, and serves room info', async () => {
      const env = makeEnv(db);
      const longCard = `  ${'あ'.repeat(120)}  `;
      const customCards = [longCard, '   ', ...Array.from({ length: 60 }, (_, i) => `  card-${i}  `)];
      const initSpy = vi.spyOn(env.ROOM, 'get');
      let capturedCards: Card[] = [];
      initSpy.mockImplementation((id) => {
        const stub = MockRoomNamespace.prototype.get.call(env.ROOM, id as unknown as { code: string });
        return {
          fetch: async (req: Request) => {
            if (req.url.endsWith('/init')) {
              const payload = await req.clone().json() as { cards: Card[] };
              capturedCards = payload.cards;
            }
            return stub.fetch(req);
          },
        } as unknown as DurableObjectStub;
      });

      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host', settings: { customCards } }),
      }, env);
      expect(res.status).toBe(201);
      const { code } = await res.json() as { code: string };
      // First 50 items include 1 blank entry which is filtered out -> 49 valid cards
      expect(capturedCards).toHaveLength(49);
      expect(capturedCards[0]?.text).toBe('あ'.repeat(100));
      expect(capturedCards[1]?.text).toBe('card-0');

      const infoRes = await app.request(`http://example.com/api/rooms/${code}`, {}, env);
      expect(infoRes.status).toBe(200);
      const info = await infoRes.json() as { code: string; phase: string };
      expect(info).toMatchObject({ code, phase: 'waiting' });
    });

    it('returns 500 without inserting into D1 when Room Durable Object init fails', async () => {
      const env = makeEnv(db);
      vi.spyOn(env.ROOM, 'get').mockReturnValue({
        fetch: async () => new Response('init error', { status: 500 }),
      } as unknown as DurableObjectStub);

      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostName: 'Host' }),
      }, env);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'room_init_failed' });
      expect(db.inserts.filter((entry) => entry.query.includes('INSERT INTO rooms'))).toHaveLength(0);
    });

    it('ignores invalid category names instead of binding them in the card query', async () => {
      const queries: Array<{ query: string; params: (string | number)[] }> = [];
      const prepareSpy = vi.spyOn(db, 'prepare');
      prepareSpy.mockImplementation((query: string) => {
        const stmt = MockD1Database.prototype.prepare.call(db, query);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...params: (string | number)[]) => {
          queries.push({ query, params });
          return origBind(...params);
        };
        return stmt;
      });

      const res = await app.request('http://example.com/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostName: 'Host',
          settings: { categories: ['adventure', 'unknown_cat', "'; DROP TABLE cards;--"] },
        }),
      }, makeEnv(db));
      expect(res.status).toBe(201);
      const cardQuery = queries.find((q) => q.query.includes('FROM cards'));
      expect(cardQuery).toBeDefined();
      expect(cardQuery?.query).toContain('AND category IN (?)');
      expect(cardQuery?.params[0]).toBe('adventure');
      expect(cardQuery?.params).not.toContain('unknown_cat');
    });
  });

  describe('GET /api/admin/stats', () => {
    it('returns 401 without token', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/admin/stats', {}, env);
      expect(res.status).toBe(401);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('unauthorized');
    });

    it('returns 401 with invalid token', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/admin/stats', {
        headers: { Authorization: 'Bearer invalid-token' },
      }, env);
      expect(res.status).toBe(401);
    });
  });

  describe('POST /api/admin/login', () => {
    it('returns 401 with wrong password', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      }, env);
      expect(res.status).toBe(401);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('unauthorized');
    });

    it('returns token with correct password', async () => {
      const env = makeEnv(db);
      const res = await app.request('http://example.com/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-password' }),
      }, env);
      expect(res.status).toBe(200);
      const body = await res.json() as { token: string };
      expect(typeof body.token).toBe('string');
    });

    it('admin stats accessible with valid token after login', async () => {
      const env = makeEnv(db);
      const loginRes = await app.request('http://example.com/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-password' }),
      }, env);
      const { token } = await loginRes.json() as { token: string };

      const statsRes = await app.request('http://example.com/api/admin/stats', {
        headers: { Authorization: `Bearer ${token}` },
      }, env);
      expect(statsRes.status).toBe(200);
      const body = await statsRes.json() as { totalCards: number; totalRooms: number; totalMemories: number };
      expect(typeof body.totalCards).toBe('number');
      expect(typeof body.totalRooms).toBe('number');
      expect(typeof body.totalMemories).toBe('number');
    });
  });
});
