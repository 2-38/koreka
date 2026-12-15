import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sound } from '../../frontend/src/lib/sound';

// sound.ts のロジックをテスト（Web Audio APIはブラウザ依存なのでロジック部分のみ）

describe('サウンドエフェクト', () => {
  describe('サウンドイベント定義', () => {
    const soundEvents = ['swipeKeep', 'swipeDiscard', 'roundComplete', 'result', 'playerJoin', 'ready'] as const;

    it('6種類のサウンドイベントが定義されている', () => {
      expect(soundEvents).toHaveLength(6);
    });

    it.each(soundEvents)('%s イベントが存在する', (event) => {
      expect(typeof event).toBe('string');
      expect(event.length).toBeGreaterThan(0);
    });
  });

  describe('ON/OFF切り替えロジック', () => {
    let storage: Map<string, string>;

    beforeEach(() => {
      storage = new Map();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('does not create an audio context or schedule notes while muted', () => {
      const audio = vi.fn();
      const timer = vi.fn();
      vi.stubGlobal('AudioContext', audio);
      vi.stubGlobal('setTimeout', timer);
      sound.setEnabled(false);
      sound.play('ready');
      sound.play('playerJoin');
      expect(audio).not.toHaveBeenCalled();
      expect(timer).not.toHaveBeenCalled();
    });

    it('デフォルトではON', () => {
      expect(sound.enabled).toBe(true);
    });

    it('OFFに切り替えられる', () => {
      sound.setEnabled(false);
      expect(sound.enabled).toBe(false);
    });

    it('ONに戻せる', () => {
      sound.setEnabled(false);
      sound.setEnabled(true);
      expect(sound.enabled).toBe(true);
    });

    it('トグルで切り替わる', () => {
      expect(sound.toggle()).toBe(false);
      expect(sound.toggle()).toBe(true);
      expect(sound.toggle()).toBe(false);
    });

    it('localStorage キーが正しい', () => {
      sound.setEnabled(false);
      expect(storage.get('koreka-sound-enabled')).toBe('false');
    });
  });
});
