import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accountsApi,
  clearApiCache,
  fetchWithSwr,
  forecastApi,
  getCachedData,
  invalidateCacheForMutation,
  quickPresetsApi,
} from '../src/api/client';

describe('ADR-0051: API Client In-Flight Dedup, Lightweight SWR & Domain-Scoped Invalidation', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearApiCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearApiCache();
    vi.restoreAllMocks();
  });

  it('deduplicates concurrent identical GET requests into a single fetch call', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    globalThis.fetch = fetchMock as any;

    const p1 = accountsApi.list('all');
    const p2 = accountsApi.list('all');

    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(
      new Response(JSON.stringify({ success: true, data: [{ id: 'a1', name: '薪轉戶' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"v1"' },
      }),
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual([{ id: 'a1', name: '薪轉戶' }]);
    expect(r2).toEqual([{ id: 'a1', name: '薪轉戶' }]);
  });

  it('serves cached data immediately via fetchWithSwr and updates silently only when server returns 200', async () => {
    const fetchMock = vi
      .fn()
      // 1st call: cold 200 with ETag
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { v: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
        }),
      )
      // 2nd call: 304 Not Modified
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      // 3rd call: 200 fresh update (e.g. partner added shared tx)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { v: 2 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"e2"' },
        }),
      );
    globalThis.fetch = fetchMock as any;

    const events1: Array<{ data: any; cached: boolean }> = [];
    await fetchWithSwr('/dashboard/bootstrap?scope=all', (d, c) => events1.push({ data: d, cached: c }));
    expect(events1).toEqual([{ data: { v: 1 }, cached: false }]);

    const events2: Array<{ data: any; cached: boolean }> = [];
    await fetchWithSwr('/dashboard/bootstrap?scope=all', (d, c) => events2.push({ data: d, cached: c }));
    // 304: emits cached once, no redundant re-render
    expect(events2).toEqual([{ data: { v: 1 }, cached: true }]);

    const events3: Array<{ data: any; cached: boolean }> = [];
    await fetchWithSwr('/dashboard/bootstrap?scope=all', (d, c) => events3.push({ data: d, cached: c }));
    // 200: emits cached immediately, then fresh update
    expect(events3).toEqual([
      { data: { v: 1 }, cached: true },
      { data: { v: 2 }, cached: false },
    ]);
  });

  it('invalidates only affected cache domains on mutation instead of wiping unrelated caches', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      return Promise.resolve(
        new Response(JSON.stringify({ success: true, data: { url } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: `"${url}"` },
        }),
      );
    });
    globalThis.fetch = fetchMock as any;

    await Promise.all([
      quickPresetsApi.list(),
      forecastApi.get('all'),
      accountsApi.list('all'),
    ]);

    expect(getCachedData('/quick-presets')).toBeDefined();
    expect(getCachedData('/forecast?scope=all')).toBeDefined();
    expect(getCachedData('/accounts?scope=all')).toBeDefined();

    // Mutating quick-presets should invalidate /quick-presets, NOT /forecast or /accounts
    invalidateCacheForMutation('/quick-presets');
    expect(getCachedData('/quick-presets')).toBeUndefined();
    expect(getCachedData('/forecast?scope=all')).toBeDefined();
    expect(getCachedData('/accounts?scope=all')).toBeDefined();
  });
});
