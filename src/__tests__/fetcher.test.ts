import { afterEach, expect, it, vi } from 'vitest';
import { authFetcher } from '../../frontend/src/lib/fetcher';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('reports an expired login even when the 401 response is not JSON', async () => {
  const request = vi.fn().mockResolvedValue(new Response('Login required', { status: 401 }));
  vi.stubGlobal('fetch', request);

  await expect(authFetcher('/api/example', 'fixture')).rejects.toThrow(/^Unauthorized$/);
});

it('returns the signed-in response and sends the session in the authorization header', async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', request);

  await expect(authFetcher('/api/example', 'fixture')).resolves.toEqual({ ok: true });
  expect(request).toHaveBeenCalledWith('/api/example', { headers: { Authorization: 'Bearer fixture' } });
});
