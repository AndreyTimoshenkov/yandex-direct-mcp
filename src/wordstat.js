// Client for the Yandex Wordstat API (Yandex Cloud Search API v2).
// Docs: https://yandex.cloud/en/docs/search-api/ (Wordstat section)
import { YandexApiError } from './direct.js';

export const DEVICES = ['DEVICE_ALL', 'DEVICE_DESKTOP', 'DEVICE_PHONE', 'DEVICE_TABLET'];

export class WordstatClient {
  constructor(cfg, fetchImpl = globalThis.fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  ensureAuth() {
    if (!this.cfg.apiKey && !this.cfg.iamToken) {
      throw new YandexApiError(
        'Wordstat is not configured. Set YANDEX_WORDSTAT_API_KEY and YANDEX_CLOUD_FOLDER_ID (see README, "Get Wordstat access").',
      );
    }
    if (!this.cfg.folderId) {
      throw new YandexApiError('YANDEX_CLOUD_FOLDER_ID is not set (the Yandex Cloud folder ID, starts with "b1g").');
    }
  }

  async call(method, body) {
    this.ensureAuth();
    const auth = this.cfg.apiKey ? `Api-Key ${this.cfg.apiKey}` : `Bearer ${this.cfg.iamToken}`;
    const res = await this.fetch(`${this.cfg.baseUrl}/${method}`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, folderId: this.cfg.folderId }),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new YandexApiError(`Wordstat returned non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }
    if (!res.ok) {
      const hint =
        data.code === 7
          ? ' Check that the service account has the search-api.webSearch.user role on the folder and that the folder ID is correct.'
          : '';
      throw new YandexApiError(`Wordstat error (HTTP ${res.status}): ${data.message || text.slice(0, 300)}${hint}`);
    }
    return data;
  }

  async topRequests({ phrase, numPhrases = 50, regions, devices }) {
    const data = await this.call('topRequests', {
      phrase,
      numPhrases,
      ...(regions?.length ? { regions: regions.map(String) } : {}),
      ...(devices?.length ? { devices } : {}),
    });
    const conv = (arr = []) => arr.map((r) => ({ phrase: r.phrase, count: Number(r.count) }));
    return {
      totalCount: Number(data.totalCount ?? 0),
      results: conv(data.results),
      associations: conv(data.associations),
    };
  }

  async dynamics({ phrase, period = 'PERIOD_MONTHLY', fromDate, toDate, regions, devices }) {
    const data = await this.call('dynamics', {
      phrase,
      period,
      fromDate: toRfc3339(fromDate),
      ...(toDate ? { toDate: toRfc3339(toDate) } : {}),
      ...(regions?.length ? { regions: regions.map(String) } : {}),
      ...(devices?.length ? { devices } : {}),
    });
    return (data.results || []).map((r) => ({ date: r.date, count: Number(r.count), share: Number(r.share) }));
  }

  async regions({ phrase, region = 'REGION_ALL', devices }) {
    const data = await this.call('regions', { phrase, region, ...(devices?.length ? { devices } : {}) });
    return (data.results || []).map((r) => ({
      region: r.region,
      count: Number(r.count),
      share: Number(r.share),
      affinityIndex: Number(r.affinityIndex),
    }));
  }

  async regionsTree() {
    if (!this._tree) this._tree = (await this.call('getRegionsTree', {})).regions || [];
    return this._tree;
  }
}

function toRfc3339(d) {
  if (!d) return d;
  return /T/.test(d) ? d : `${d}T00:00:00Z`;
}

// Merge many top-requests results into one de-duplicated keyword list.
export function mergeKeywords(batches, { minCount = 0, exclude = [] } = {}) {
  const map = new Map();
  const ex = exclude.map((w) => w.toLowerCase());
  for (const { seed, results } of batches) {
    for (const r of results) {
      const key = r.phrase.trim().toLowerCase();
      if (r.count < minCount) continue;
      if (ex.some((w) => key.includes(w))) continue;
      const prev = map.get(key);
      if (!prev || prev.count < r.count) map.set(key, { phrase: r.phrase.trim(), count: r.count, seeds: [...new Set([...(prev?.seeds || []), seed])] });
      else prev.seeds = [...new Set([...prev.seeds, seed])];
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}
