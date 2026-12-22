import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, ClientMessage, ServerMessage } from '../types';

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
    return this.sent.map((entry) => JSON.parse(entry) as ServerMessage);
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

interface DeckRow {
  id: string;
  name: string;
  cards: string;
  created_at: string;
}

interface RoomRow {
  id: string;
  code: string;
  result_card_id: string | null;
}

interface MemoryRow {
  id: string;
  room_id: string;
  comment: string;
  created_at: string;
}

interface PopularCardRow {
  id: string;
  text: string;
  category: string;
  generated: number;
  times_selected: number;
}

class StatefulMockD1 {
  readonly queries: Array<{ sql: string; params: unknown[] }> = [];
  readonly decks: DeckRow[] = [];
  readonly rooms: RoomRow[] = [];
  readonly memories: MemoryRow[] = [];
  readonly popularRows: PopularCardRow[] = [];
  readonly cards: Array<{ id: string; text: string; category: string; generated: number }> = [];

  prepare(sql: string) {
    let params: unknown[] = [];
    const statement = {
      bind: (...args: unknown[]) => {
        params = args;
        return statement;
      },
      first: async <T,>(): Promise<T | null> => {
        this.queries.push({ sql, params });
        if (sql.includes('FROM decks WHERE id = ?')) {
          const found = this.decks.find((deck) => deck.id === params[0]);
          return (found ?? null) as T | null;
        }
        if (sql.includes('SELECT id FROM rooms WHERE code = ?')) {
          const found = this.rooms.find((room) => room.code === params[0]);
          return (found ? { id: found.id } : null) as T | null;
        }
        if (sql.includes('COUNT(*) as total FROM cards')) {
          return { total: this.cards.length } as T;
        }
        if (sql.includes('COUNT(*) as total FROM rooms')) {
          return { total: this.rooms.length } as T;
        }
        if (sql.includes('COUNT(*) as total FROM memories')) {
          return { total: this.memories.length } as T;
        }
        return null;
      },
      all: async <T,>(): Promise<{ results: T[] }> => {
        this.queries.push({ sql, params });
        if (sql.includes('FROM decks ORDER BY')) {
          return { results: [...this.decks].reverse() as T[] };
        }
        if (sql.includes('FROM memories WHERE room_id = ?')) {
          const filtered = this.memories.filter((memory) => memory.room_id === params[0]);
          return { results: filtered as T[] };
        }
        if (sql.includes('FROM rooms r') && sql.includes('JOIN cards c')) {
          const limit = typeof params[0] === 'number' ? params[0] : 20;
          return { results: this.popularRows.slice(0, limit) as T[] };
        }
        if (sql.includes('FROM cards WHERE category = ?')) {
          const category = String(params[0]);
          const limit = Number(params[1] ?? 20);
          const filtered = this.cards.filter((card) => card.category === category).slice(0, limit);
          return { results: filtered as T[] };
        }
        return { results: [] as T[] };
      },
      run: async () => {
        this.queries.push({ sql, params });
        if (sql.includes('INSERT INTO decks')) {
          this.decks.push({
            id: String(params[0]),
            name: String(params[1]),
            cards: String(params[2]),
            created_at: '2026-12-22T00:00:00Z',
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('INSERT INTO memories')) {
          this.memories.push({
            id: String(params[0]),
            room_id: String(params[1]),
            comment: String(params[2]),
            created_at: '2026-12-22T00:00:00Z',
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('UPDATE rooms SET result_card_id = ? WHERE code = ?')) {
          const target = this.rooms.find((room) => room.code === params[1]);
          if (!target) {
            return { success: true, meta: { changes: 0 } };
          }
          target.result_card_id = String(params[0]);
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 1 } };
      },
    };
    return statement;
  }

  batch(statements: Array<{ run: () => Promise<unknown> }>) {
    return Promise.all(statements.map((stmt) => stmt.run()));
  }
}

function makeEnv(db: StatefulMockD1, roomFetch = vi.fn(async () => new Response('upgraded', { status: 200 }))) {
  const idFromName = vi.fn((code: string) => ({ code, toString: () => `room-${code}` }));
  const get = vi.fn(() => ({ fetch: roomFetch }));
  return {
    env: {
      DB: db as unknown as D1Database,
      GEMINI_API_KEY: 'test-key',
      ADMIN_PASSWORD: 'secret-admin-password',
      ROOM: { idFromName, get } as unknown as DurableObjectNamespace,
    },
    idFromName,
    get,
    roomFetch,
  };
}

describe('HTTP API & WebSocket contracts', () => {
  let db: StatefulMockD1;

  beforeEach(() => {
    uuidCounter = 0;
    db = new StatefulMockD1();
    db.cards.push(
      { id: 'c-food-1', text: 'ラーメン', category: 'food', generated: 0 },
      { id: 'c-food-2', text: '焼肉', category: 'food', generated: 1 },
      { id: 'c-chill-1', text: '散歩', category: 'chill', generated: 0 },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('GET /api/rooms/:code/ws', () => {
    it('returns 426 without touching Durable Object when Upgrade header is missing or not websocket', async () => {
      const { env, idFromName, roomFetch } = makeEnv(db);

      const missingHeader = await app.request('http://example.com/api/rooms/4321/ws', {}, env);
      expect(missingHeader.status).toBe(426);
      expect(await missingHeader.text()).toBe('Expected WebSocket upgrade');

      const wrongUpgrade = await app.request('http://example.com/api/rooms/4321/ws', {
        headers: { Upgrade: 'h2c' },
      }, env);
      expect(wrongUpgrade.status).toBe(426);
      expect(idFromName).not.toHaveBeenCalled();
      expect(roomFetch).not.toHaveBeenCalled();
    });

    it('forwards websocket upgrade requests and headers to the room Durable Object', async () => {
      const { env, idFromName, roomFetch } = makeEnv(db);

      const res = await app.request('http://example.com/api/rooms/4321/ws', {
        headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
      }, env);
      expect(res.status).toBe(200);
      expect(idFromName).toHaveBeenCalledWith('4321');
      expect(roomFetch).toHaveBeenCalledTimes(1);
      const forwardedReq = roomFetch.mock.calls[0]?.[0] as unknown as Request;
      expect(new URL(forwardedReq.url).pathname).toBe('/ws');
      expect(forwardedReq.headers.get('Upgrade')).toBe('websocket');
      expect(forwardedReq.headers.get('Sec-WebSocket-Key')).toBe('dGhlIHNhbXBsZSBub25jZQ==');
    });
  });

  describe('Custom Decks CRUD contracts', () => {
    it('rejects whitespace-only card lists with 400 and persists trimmed/truncated deck data', async () => {
      const { env } = makeEnv(db);

      const blankRes = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '空カードデッキ', cards: ['   ', '\t\n'] }),
      }, env);
      expect(blankRes.status).toBe(400);
      expect(await blankRes.json()).toEqual({ error: 'at least one card required' });

      const longName = `  ${'デ'.repeat(120)}  `;
      const createRes = await app.request('http://example.com/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: longName, cards: ['  海に行く  ', '', '  カラオケ '] }),
      }, env);
      expect(createRes.status).toBe(201);
      const created = await createRes.json() as { id: string; name: string; cardCount: number };
      expect(created.name).toBe('デ'.repeat(100));
      expect(created.cardCount).toBe(2);

      const listRes = await app.request('http://example.com/api/decks', {}, env);
      expect(listRes.status).toBe(200);
      const listed = await listRes.json() as { decks: Array<{ id: string; name: string; cardCount: number; createdAt: string }> };
      expect(listed.decks).toEqual([
        { id: created.id, name: 'デ'.repeat(100), cardCount: 2, createdAt: '2026-12-22T00:00:00Z' },
      ]);

      const detailRes = await app.request(`http://example.com/api/decks/${created.id}`, {}, env);
      expect(detailRes.status).toBe(200);
      expect(await detailRes.json()).toEqual({
        id: created.id,
        name: 'デ'.repeat(100),
        cards: ['海に行く', 'カラオケ'],
        createdAt: '2026-12-22T00:00:00Z',
      });

      const missingRes = await app.request('http://example.com/api/decks/missing-deck-id', {}, env);
      expect(missingRes.status).toBe(404);
      expect(await missingRes.json()).toEqual({ error: 'deck_not_found' });
    });
  });

  describe('Memories & Room Result contracts', () => {
    it('creates trimmed/500-char-capped memories, scopes GET memories by room, and handles 404', async () => {
      const { env } = makeEnv(db);
      db.rooms.push(
        { id: 'room-1111', code: '1111', result_card_id: null },
        { id: 'room-2222', code: '2222', result_card_id: null },
      );

      const longComment = `  ${'楽'.repeat(600)}  `;
      const postRes = await app.request('http://example.com/api/rooms/1111/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: longComment }),
      }, env);
      expect(postRes.status).toBe(201);
      const posted = await postRes.json() as { id: string; comment: string };
      expect(posted.comment).toBe('楽'.repeat(500));

      await app.request('http://example.com/api/rooms/2222/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: '別ルームの思い出' }),
      }, env);

      const getRes = await app.request('http://example.com/api/rooms/1111/memories', {}, env);
      expect(getRes.status).toBe(200);
      const body = await getRes.json() as { memories: Array<{ id: string; comment: string }> };
      expect(body.memories).toHaveLength(1);
      expect(body.memories[0]?.comment).toBe('楽'.repeat(500));

      const missingGet = await app.request('http://example.com/api/rooms/9999/memories', {}, env);
      expect(missingGet.status).toBe(404);
      expect(await missingGet.json()).toEqual({ error: 'room_not_found' });
    });

    it('validates cardId and room existence on POST /api/rooms/:code/result', async () => {
      const { env } = makeEnv(db);
      db.rooms.push({ id: 'room-1111', code: '1111', result_card_id: null });

      const missingCard = await app.request('http://example.com/api/rooms/1111/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }, env);
      expect(missingCard.status).toBe(400);
      expect(await missingCard.json()).toEqual({ error: 'card_id_required' });

      const missingRoom = await app.request('http://example.com/api/rooms/9999/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: 'c-food-1' }),
      }, env);
      expect(missingRoom.status).toBe(404);
      expect(await missingRoom.json()).toEqual({ error: 'room_not_found' });

      const okRes = await app.request('http://example.com/api/rooms/1111/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: 'c-food-1' }),
      }, env);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });
      expect(db.rooms[0]?.result_card_id).toBe('c-food-1');
    });
  });

  describe('Cards sample & popular query clamping and mapping', () => {
    it('returns empty list without querying D1 for invalid sample category and clamps sample limits', async () => {
      const { env } = makeEnv(db);

      const unknownCat = await app.request('http://example.com/api/cards/sample?category=invalid', {}, env);
      expect(unknownCat.status).toBe(200);
      expect(await unknownCat.json()).toEqual({ cards: [], count: 0 });
      expect(db.queries).toHaveLength(0);

      const lowLimit = await app.request('http://example.com/api/cards/sample?category=food&limit=0', {}, env);
      expect(lowLimit.status).toBe(200);
      expect(await lowLimit.json()).toMatchObject({ count: 1 });
      expect(db.queries.at(-1)?.params).toEqual(['food', 1]);

      const highLimit = await app.request('http://example.com/api/cards/sample?category=food&limit=999', {}, env);
      expect(highLimit.status).toBe(200);
      expect(db.queries.at(-1)?.params).toEqual(['food', 200]);

      const nanLimit = await app.request('http://example.com/api/cards/sample?category=food&limit=abc', {}, env);
      expect(nanLimit.status).toBe(200);
      expect(db.queries.at(-1)?.params).toEqual(['food', 20]);
    });

    it('maps generated integer flag and times_selected and clamps popular limits to [1, 200]', async () => {
      const { env } = makeEnv(db);
      db.popularRows.push(
        { id: 'c-food-1', text: 'ラーメン', category: 'food', generated: 0, times_selected: 12 },
        { id: 'c-food-2', text: '焼肉', category: 'food', generated: 1, times_selected: 7 },
      );

      const res = await app.request('http://example.com/api/cards/popular?limit=999', {}, env);
      expect(res.status).toBe(200);
      expect(db.queries.at(-1)?.params).toEqual([200]);
      expect(await res.json()).toEqual({
        cards: [
          { id: 'c-food-1', text: 'ラーメン', category: 'food', generated: false, timesSelected: 12 },
          { id: 'c-food-2', text: '焼肉', category: 'food', generated: true, timesSelected: 7 },
        ],
        count: 2,
      });

      const clampedLow = await app.request('http://example.com/api/cards/popular?limit=-5', {}, env);
      expect(clampedLow.status).toBe(200);
      expect(db.queries.at(-1)?.params).toEqual([1]);
    });
  });

  describe('Admin token auth & 24h TTL expiry', () => {
    it('rejects non-Bearer headers and expires issued tokens after 24 hours', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'));
      const { env } = makeEnv(db);

      const loginRes = await app.request('http://example.com/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'secret-admin-password' }),
      }, env);
      expect(loginRes.status).toBe(200);
      const { token } = await loginRes.json() as { token: string };

      const nonBearer = await app.request('http://example.com/api/admin/stats', {
        headers: { Authorization: `Token ${token}` },
      }, env);
      expect(nonBearer.status).toBe(401);

      const validBeforeExpiry = await app.request('http://example.com/api/admin/stats', {
        headers: { Authorization: `Bearer ${token}` },
      }, env);
      expect(validBeforeExpiry.status).toBe(200);

      vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
      const expired = await app.request('http://example.com/api/admin/stats', {
        headers: { Authorization: `Bearer ${token}` },
      }, env);
      expect(expired.status).toBe(401);
      expect(await expired.json()).toEqual({ error: 'unauthorized' });
    });
  });

  describe('Host handover on waiting-phase disconnect cleanup', () => {
    it('transfers hostId to the next remaining player when the disconnected host is cleaned up by alarm', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-22T00:00:00.000Z'));
      const store = new Map<string, unknown>();
      const acceptedWs: MockWebSocket[] = [];
      const state = {
        acceptWebSocket: vi.fn((ws: MockWebSocket) => { acceptedWs.push(ws); }),
        getWebSockets: vi.fn(() => acceptedWs.filter((ws) => ws.readyState === 1)),
        storage: {
          get: vi.fn(async (key: string) => store.get(key)),
          put: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
          delete: vi.fn(async (key: string) => store.delete(key)),
          deleteAll: vi.fn(async () => { store.clear(); }),
          setAlarm: vi.fn(async () => {}),
        },
      } as unknown as DurableObjectState;

      const room = new RoomDurableObject(state, {});
      const cards: Card[] = Array.from({ length: 6 }, (_, i) => ({
        id: `card-${i + 1}`,
        text: `お題${i + 1}`,
        category: 'adventure',
        generated: false,
      }));
      await room.fetch(new Request('http://internal/init', {
        method: 'POST',
        body: JSON.stringify({ code: '7777', cards, cardsPerPlayer: 2 }),
      }));

      const send = (ws: MockWebSocket, msg: ClientMessage) =>
        room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(msg));

      const hostWs = new MockWebSocket();
      const bobWs = new MockWebSocket();
      const charlieWs = new MockWebSocket();
      acceptedWs.push(hostWs, bobWs, charlieWs);

      await send(hostWs, { type: 'join', name: 'Alice' });
      await send(bobWs, { type: 'join', name: 'Bob' });
      await send(charlieWs, { type: 'join', name: 'Charlie' });

      const bobId = (bobWs.getSent().find((m) => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>).playerId;
      hostWs.readyState = 3;
      await room.webSocketClose(hostWs as unknown as WebSocket);
      vi.advanceTimersByTime(31_000);
      await room.alarm();

      const infoRes = await room.fetch(new Request('http://internal/info'));
      const info = await infoRes.json() as { hostId: string; players: Array<{ id: string; name: string }> };
      expect(info.hostId).toBe(bobId);
      expect(info.players.map((p) => p.name)).toEqual(['Bob', 'Charlie']);

      await send(charlieWs, { type: 'ready' });
      bobWs.clearSent();
      await send(bobWs, { type: 'start' });
      expect(bobWs.getSent().some((m) => m.type === 'deal')).toBe(true);
    });
  });
});
