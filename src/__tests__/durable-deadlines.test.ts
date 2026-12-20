import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Card, ClientMessage, ServerMessage } from '../types';

// --- Mocks for Cloudflare runtime ---

class MockWebSocket {
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  readyState = 1;
  private _attachment: unknown = null;
  send(data: string) { this.sent.push(data); }
  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }
  serializeAttachment(data: unknown) { this._attachment = structuredClone(data); }
  deserializeAttachment() { return this._attachment; }
  getSent(): ServerMessage[] { return this.sent.map(s => JSON.parse(s)); }
  clearSent() { this.sent = []; }
}

class MockWebSocketPair {
  0: MockWebSocket;
  1: MockWebSocket;
  constructor() { this[0] = new MockWebSocket(); this[1] = new MockWebSocket(); }
}

let uuidCounter = 0;
Object.assign(globalThis, {
  WebSocket: MockWebSocket,
  WebSocketPair: MockWebSocketPair,
  DurableObject: class {},
});

vi.stubGlobal('crypto', {
  ...globalThis.crypto,
  randomUUID: () => {
    uuidCounter++;
    return `${String(uuidCounter).padStart(8, '0')}-0000-0000-0000-000000000000`;
  },
});

const { RoomDurableObject } = await import('../durable-objects/room');

// --- Helpers ---

function makeMockState() {
  const store = new Map<string, unknown>();
  const acceptedWs: MockWebSocket[] = [];
  const state = {
    acceptWebSocket: vi.fn((ws: MockWebSocket) => { acceptedWs.push(ws); }),
    getWebSockets: vi.fn(() => acceptedWs.filter(ws => ws.readyState === 1)),
    storage: {
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
      delete: vi.fn(async (key: string) => store.delete(key)),
      deleteAll: vi.fn(async () => { store.clear(); }),
      setAlarm: vi.fn(async () => {}),
    },
  } as unknown as DurableObjectState;
  return { state, store, acceptedWs };
}

function setAlarmCalls(state: DurableObjectState): number[] {
  const spy = state.storage.setAlarm as unknown as { mock: { calls: [number][] } };
  return spy.mock.calls.map(c => c[0]);
}

function makeCards(count: number): Card[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `card-${i + 1}`,
    text: `テストカード${i + 1}`,
    category: 'adventure' as const,
    generated: false,
  }));
}

async function initRoom(room: InstanceType<typeof RoomDurableObject>, code: string, cards: Card[], cardsPerPlayer = 5) {
  await room.fetch(new Request('http://internal/init', {
    method: 'POST',
    body: JSON.stringify({ code, cards, cardsPerPlayer }),
  }));
}

function sendMsg(room: InstanceType<typeof RoomDurableObject>, ws: MockWebSocket, msg: ClientMessage) {
  return room.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(msg));
}

function getSent(ws: MockWebSocket): ServerMessage[] {
  return ws.getSent();
}

// --- Tests ---

describe('Durable deadlines (storage + alarm による再起動耐久)', () => {
  let room: InstanceType<typeof RoomDurableObject>;
  let state: DurableObjectState;
  let store: Map<string, unknown>;
  let acceptedWs: MockWebSocket[];

  beforeEach(() => {
    vi.useFakeTimers();
    uuidCounter = 0;
    ({ state, store, acceptedWs } = makeMockState());
    room = new RoomDurableObject(state, {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** 2人を選択フェーズまで進める */
  async function setupSelecting() {
    await initRoom(room, '1234', makeCards(4), 2);
    const ws1 = new MockWebSocket();
    const ws2 = new MockWebSocket();
    // runtimeにacceptされたWebSocketとして登録（ハイバネーション復帰時のgetWebSockets()相当）
    acceptedWs.push(ws1, ws2);
    await sendMsg(room, ws1, { type: 'join', name: 'Alice' });
    await sendMsg(room, ws2, { type: 'join', name: 'Bob' });
    await sendMsg(room, ws2, { type: 'ready' });
    await sendMsg(room, ws1, { type: 'start' });
    return { ws1, ws2 };
  }

  /** 2人を最終投票フェーズまで進める */
  async function setupFinalVote() {
    const { ws1, ws2 } = await setupSelecting();
    const aliceId = (getSent(ws1).find(m => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>).playerId;

    const deal1 = getSent(ws1).find(m => m.type === 'deal') as Extract<ServerMessage, { type: 'deal' }>;
    const deal2 = getSent(ws2).find(m => m.type === 'deal') as Extract<ServerMessage, { type: 'deal' }>;
    await sendMsg(room, ws1, { type: 'select', cardIds: [deal1.cards[0].id] });
    await sendMsg(room, ws2, { type: 'select', cardIds: [deal2.cards[0].id] });

    const fv = getSent(ws1).find(m => m.type === 'final_vote') as Extract<ServerMessage, { type: 'final_vote' }>;
    expect(fv).toBeDefined();
    return { ws1, ws2, aliceId, survivors: fv.cards };
  }

  it('選択フェーズ開始で締切がstorageに保存され、その時刻にalarmが設定される', async () => {
    await setupSelecting();

    const deadline = store.get('selectDeadlineAt');
    expect(typeof deadline).toBe('number');
    expect(setAlarmCalls(state)).toContain(deadline);
  });

  it('DOが再起動（ハイバネーション復帰）しても選択締切でゲームが進む', async () => {
    const { ws1, ws2 } = await setupSelecting();

    // 誰も選択しないまま、インメモリタイマーを失った新インスタンス（復帰）がalarmを受ける
    ws1.clearSent();
    ws2.clearSent();
    const restored = new RoomDurableObject(state, {});
    vi.setSystemTime(Date.now() + 31_000);
    await restored.alarm();

    // 自動選択の通知が届き、ゲームが先へ進む
    const aliceTimeout = getSent(ws1).find(m => m.type === 'error' && m.message === 'selection_timeout');
    expect(aliceTimeout).toBeDefined();
    const progressed = getSent(ws1).some(m => m.type === 'pass' || m.type === 'final_vote');
    expect(progressed).toBe(true);
  });

  it('DOが再起動しても投票締切で結果が出て、既存の票が保持される', async () => {
    const { ws1, ws2, aliceId, survivors } = await setupFinalVote();

    // Aliceだけ投票してから復帰
    await sendMsg(room, ws1, { type: 'vote', cardId: survivors[0].id });
    ws1.clearSent();
    ws2.clearSent();

    const restored = new RoomDurableObject(state, {});
    vi.setSystemTime(Date.now() + 31_000);
    await restored.alarm();

    const r = getSent(ws1).find(m => m.type === 'result') as Extract<ServerMessage, { type: 'result' }>;
    expect(r).toBeDefined();
    // Aliceの票はstorageから復元され、上書きされていない
    expect(r.votes[aliceId]).toBe(survivors[0].id);
    expect(Object.keys(r.votes).length).toBe(2);
    expect(getSent(ws1).find(m => m.type === 'error' && m.message === 'vote_timeout')).toBeUndefined();
    // Bobは未投票のため自動投票される
    const bobTimeout = getSent(ws2).find(m => m.type === 'error' && m.message === 'vote_timeout');
    expect(bobTimeout).toBeDefined();
  });

  it('切断クリーンアップ後もTTL（2時間）alarmが再設定される', async () => {
    await initRoom(room, '1234', makeCards(4), 2);
    const ws1 = new MockWebSocket();
    const ws2 = new MockWebSocket();
    await sendMsg(room, ws1, { type: 'join', name: 'Alice' });
    await sendMsg(room, ws2, { type: 'join', name: 'Bob' });

    await room.webSocketClose(ws2 as unknown as WebSocket);
    await room.alarm();

    // クリーンアップ後もTTLがalarmに残っている（最後のsetAlarmは2時間後のTTL）
    const calls = setAlarmCalls(state);
    const last = calls[calls.length - 1];
    expect(last).toBeGreaterThan(Date.now() + 60 * 60 * 1000);

    // Bobはプレイヤーリストから削除されている
    const playersMsgs = getSent(ws1).filter(m => m.type === 'players') as Extract<ServerMessage, { type: 'players' }>[];
    expect(playersMsgs.length).toBeGreaterThan(0);
    expect(playersMsgs[playersMsgs.length - 1].players.length).toBe(1);
  });

  it('WS切断後にDOがevictされても同じplayerIdで再接続できる（game_in_progressで詰まらない）', async () => {
    const { ws1 } = await setupSelecting();
    const aliceId = (getSent(ws1).find(m => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>).playerId;

    // AliceのWSが落ちる（携帯スリープ等）→ 名簿上はws=nullで残る
    ws1.readyState = 3;
    await room.webSocketClose(ws1 as unknown as WebSocket);

    // その後DOがevictされ、インメモリの状態を失った新インスタンスが復帰する
    const restored = new RoomDurableObject(state, {});

    // Aliceが同じplayerIdで再接続する
    const ws1b = new MockWebSocket();
    acceptedWs.push(ws1b);
    await sendMsg(restored, ws1b, { type: 'join', name: 'Alice', playerId: aliceId });

    const msgs = getSent(ws1b);
    expect(msgs.find(m => m.type === 'error' && m.message === 'game_in_progress')).toBeUndefined();
    expect(msgs.find(m => m.type === 'welcome')).toBeDefined();
    // まだ未選択なので手札が再送され、続きから選べる
    expect(msgs.find(m => m.type === 'deal')).toBeDefined();
  });

  it('選択済みプレイヤーが再接続してもdealは再送されない（選択の上書き防止）', async () => {
    const { ws1 } = await setupSelecting();
    const aliceId = (getSent(ws1).find(m => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>).playerId;
    const deal1 = getSent(ws1).find(m => m.type === 'deal') as Extract<ServerMessage, { type: 'deal' }>;
    await sendMsg(room, ws1, { type: 'select', cardIds: [deal1.cards[0].id] });

    // 切断 → evict → 再接続（選択状態はstorageから復元される）
    ws1.readyState = 3;
    await room.webSocketClose(ws1 as unknown as WebSocket);
    const restored = new RoomDurableObject(state, {});
    const ws1b = new MockWebSocket();
    acceptedWs.push(ws1b);
    await sendMsg(restored, ws1b, { type: 'join', name: 'Alice', playerId: aliceId });

    const msgs = getSent(ws1b);
    expect(msgs.find(m => m.type === 'welcome')).toBeDefined();
    expect(msgs.find(m => m.type === 'deal')).toBeUndefined();
  });

  it('2時間TTL到達時は全WSをroom_expiredで閉じ、storageを全削除して締切処理や再alarmを行わない', async () => {
    const { ws1, ws2 } = await setupSelecting();
    const ttlAt = store.get('ttlAt') as number;
    expect(typeof ttlAt).toBe('number');

    ws1.clearSent();
    ws2.clearSent();
    const alarmCallsBefore = setAlarmCalls(state).length;

    const restored = new RoomDurableObject(state, {});
    vi.setSystemTime(ttlAt);
    await restored.alarm();

    expect(ws1.closeCalls).toEqual([{ code: 1000, reason: 'room_expired' }]);
    expect(ws2.closeCalls).toEqual([{ code: 1000, reason: 'room_expired' }]);
    expect(state.storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
    expect(getSent(ws1)).toEqual([]);
    expect(getSent(ws2)).toEqual([]);
    expect(setAlarmCalls(state).length).toBe(alarmCallsBefore);

    const afterExpiry = new RoomDurableObject(state, {});
    const lateWs = new MockWebSocket();
    await sendMsg(afterExpiry, lateWs, { type: 'join', name: 'Charlie' });
    expect(getSent(lateWs)).toContainEqual({ type: 'error', message: 'room_not_found' });
  });

  it('ゲーム中のrestartで選択・投票締切を削除し、TTLのみ残して古いタイマーの発火を防ぐ', async () => {
    const { ws1, ws2 } = await setupFinalVote();
    const ttlAt = store.get('ttlAt') as number;
    expect(typeof store.get('voteDeadlineAt')).toBe('number');

    ws1.clearSent();
    ws2.clearSent();
    await sendMsg(room, ws1, { type: 'restart' });

    expect(store.has('selectDeadlineAt')).toBe(false);
    expect(store.has('voteDeadlineAt')).toBe(false);
    expect(store.get('ttlAt')).toBe(ttlAt);
    expect(setAlarmCalls(state).at(-1)).toBe(ttlAt);

    ws1.clearSent();
    ws2.clearSent();
    await vi.advanceTimersByTimeAsync(31_000);
    await room.alarm();

    expect(getSent(ws1)).toEqual([]);
    expect(getSent(ws2)).toEqual([]);
    const infoRes = await room.fetch(new Request('http://internal/info'));
    expect(await infoRes.json()).toMatchObject({ phase: 'waiting', round: 0 });
  });
});
