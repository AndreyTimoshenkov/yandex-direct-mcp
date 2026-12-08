import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { mergeKeywords } from '../src/wordstat.js';

// Fake fetch that records requests and answers by URL + method.
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, headers: init.headers, body });
    const { status = 200, json, headers = {} } = handler(url, body) ?? {};
    return {
      ok: status < 400,
      status,
      headers: { get: (k) => headers[k] ?? null },
      text: async () => JSON.stringify(json ?? {}),
      arrayBuffer: async () => new ArrayBuffer(8),
    };
  };
  fn.calls = calls;
  return fn;
}

async function connect(env, handler) {
  const fetch = fakeFetch(handler);
  const server = createServer(loadConfig(env), { fetchImpl: fetch });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
  };
  return { client, call, fetch };
}

const ENV = { YANDEX_DIRECT_TOKEN: 'tok', YANDEX_WORDSTAT_API_KEY: 'key', YANDEX_CLOUD_FOLDER_ID: 'b1gfolder' };

test('lists all tools', async () => {
  const { client } = await connect(ENV, () => ({}));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['direct_create_campaign', 'direct_create_text_ad', 'direct_upload_image', 'wordstat_collect_keywords', 'direct_send_ads_to_moderation'])
    assert.ok(names.includes(n), n);
});

test('missing token gives a clear error, not a crash', async () => {
  const { call } = await connect({}, () => ({}));
  const r = await call('direct_check_connection');
  assert.ok(r.isError);
  assert.match(r.text, /YANDEX_DIRECT_TOKEN is not set/);
});

test('sends auth headers and Client-Login', async () => {
  const { call, fetch } = await connect({ ...ENV, YANDEX_DIRECT_CLIENT_LOGIN: 'client1' }, () => ({
    json: { result: { Clients: [{ Login: 'x', Currency: 'RUB' }] } },
    headers: { Units: '10/39990/40000' },
  }));
  const r = await call('direct_check_connection');
  assert.equal(r.data.apiUnits, '10/39990/40000');
  assert.equal(fetch.calls[0].url, 'https://api.direct.yandex.com/json/v5/clients');
  assert.equal(fetch.calls[0].headers.Authorization, 'Bearer tok');
  assert.equal(fetch.calls[0].headers['Client-Login'], 'client1');
  assert.ok(!r.text.includes('tok"'), 'token never returned');
});

test('create unified campaign: v501, micro-units, network default', async () => {
  const { call, fetch } = await connect(ENV, () => ({ json: { result: { AddResults: [{ Id: 111 }] } } }));
  const r = await call('direct_create_campaign', { name: 'Keepr search', weekly_budget: 3000, negative_keywords: ['free'] });
  assert.equal(r.data.campaignId, 111);
  const req = fetch.calls[0];
  assert.equal(req.url, 'https://api.direct.yandex.com/json/v501/campaigns');
  const c = req.body.params.Campaigns[0];
  assert.equal(c.UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.WeeklySpendLimit, 3_000_000_000);
  assert.equal(c.UnifiedCampaign.BiddingStrategy.Network.BiddingStrategyType, 'NETWORK_DEFAULT');
  assert.deepEqual(c.NegativeKeywords, { Items: ['free'] });
  assert.match(c.StartDate, /^\d{4}-\d{2}-\d{2}$/);
});

test('create text campaign uses v5 and TextCampaign', async () => {
  const { call, fetch } = await connect(ENV, () => ({ json: { result: { AddResults: [{ Id: 5 }] } } }));
  await call('direct_create_campaign', { name: 'x', type: 'TEXT', strategy: 'AVERAGE_CPC', average_cpc: 25.5 });
  const req = fetch.calls[0];
  assert.match(req.url, /json\/v5\/campaigns$/);
  assert.equal(req.body.params.Campaigns[0].TextCampaign.BiddingStrategy.Search.AverageCpc.AverageCpc, 25_500_000);
  assert.deepEqual(req.body.params.Campaigns[0].TextCampaign.BiddingStrategy.Network.NetworkDefault, {});
});

test('weekly budget cap blocks before any API call', async () => {
  const { call, fetch } = await connect({ ...ENV, YANDEX_DIRECT_MAX_WEEKLY_BUDGET: '5000' }, () => ({}));
  const r = await call('direct_create_campaign', { name: 'x', weekly_budget: 10000 });
  assert.ok(r.isError);
  assert.match(r.text, /above the limit/);
  assert.equal(fetch.calls.length, 0);
});

test('per-item API errors are surfaced', async () => {
  const { call } = await connect(ENV, () => ({
    json: { result: { AddResults: [{ Errors: [{ Code: 5005, Message: 'Field set incorrectly', Details: 'Name too long' }] }] } },
  }));
  const r = await call('direct_create_campaign', { name: 'x', weekly_budget: 1000 });
  assert.ok(r.isError);
  assert.match(r.text, /5005: Field set incorrectly \(Name too long\)/);
});

test('top-level API error is surfaced', async () => {
  const { call } = await connect(ENV, () => ({ json: { error: { error_code: 53, error_string: 'Authorization error', error_detail: 'Invalid token' } } }));
  const r = await call('direct_list_campaigns');
  assert.ok(r.isError);
  assert.match(r.text, /error 53: Authorization error \(Invalid token\)/);
});

test('ad group in unified campaign goes to v501 with UnifiedAdGroup', async () => {
  const { call, fetch } = await connect(ENV, (url, body) => {
    if (url.endsWith('/campaigns')) return { json: { result: { Campaigns: [{ Id: 1, Type: 'UNIFIED_CAMPAIGN' }] } } };
    return { json: { result: { AddResults: [{ Id: 22 }] } } };
  });
  const r = await call('direct_create_ad_group', { campaign_id: 1, name: 'g', region_ids: [225] });
  assert.equal(r.data.adGroupId, 22);
  const add = fetch.calls[1];
  assert.match(add.url, /v501\/adgroups$/);
  assert.deepEqual(add.body.params.AdGroups[0].UnifiedAdGroup, { OfferRetargeting: 'NO' });
});

test('text ad with image', async () => {
  const { call, fetch } = await connect(ENV, (url) => {
    if (url.endsWith('/adgroups')) return { json: { result: { AdGroups: [{ Id: 22, CampaignId: 1 }] } } };
    if (url.endsWith('/campaigns')) return { json: { result: { Campaigns: [{ Id: 1, Type: 'TEXT_CAMPAIGN' }] } } };
    return { json: { result: { AddResults: [{ Id: 333 }] } } };
  });
  const r = await call('direct_create_text_ad', {
    ad_group_id: 22, title: 'Track time effortlessly', text: 'Keepr tracks your work hours automatically.', href: 'https://example.com/?utm_source=yandex', image_hash: 'abc',
  });
  assert.equal(r.data.adId, 333);
  const ad = fetch.calls[2].body.params.Ads[0].TextAd;
  assert.equal(ad.AdImageHash, 'abc');
  assert.equal(ad.Mobile, 'NO');
  assert.match(fetch.calls[2].url, /json\/v5\/ads$/);
});

test('title over 56 chars is rejected locally', async () => {
  const { call, fetch } = await connect(ENV, () => ({}));
  const r = await call('direct_create_text_ad', { ad_group_id: 1, title: 'x'.repeat(57), text: 't', href: 'https://e.com' });
  assert.ok(r.isError);
  assert.equal(fetch.calls.length, 0);
});

test('upload image from file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'img-'));
  const p = join(dir, 'banner.png');
  await writeFile(p, Buffer.from([1, 2, 3, 4]));
  const { call, fetch } = await connect(ENV, (url, body) =>
    body.method === 'add'
      ? { json: { result: { AddResults: [{ AdImageHash: 'H1' }] } } }
      : { json: { result: { AdImages: [{ AdImageHash: 'H1', Type: 'REGULAR', Name: 'banner.png' }] } } },
  );
  const r = await call('direct_upload_image', { file_path: p });
  assert.deepEqual(r.data, { adImageHash: 'H1', type: 'REGULAR', name: 'banner.png' });
  assert.equal(fetch.calls[0].body.params.AdImages[0].ImageData, Buffer.from([1, 2, 3, 4]).toString('base64'));
});

test('moderation is blocked by default, and needs confirm when allowed', async () => {
  let s = await connect(ENV, () => ({}));
  let r = await s.call('direct_send_ads_to_moderation', { ad_ids: [1], confirm: true });
  assert.ok(r.isError);
  assert.match(r.text, /YANDEX_DIRECT_ALLOW_LAUNCH/);
  assert.equal(s.fetch.calls.length, 0);

  s = await connect({ ...ENV, YANDEX_DIRECT_ALLOW_LAUNCH: 'true' }, () => ({ json: { result: { ModerateResults: [{ Id: 1 }] } } }));
  r = await s.call('direct_send_ads_to_moderation', { ad_ids: [1] });
  assert.ok(r.isError);
  assert.match(r.text, /confirm=true/);
  r = await s.call('direct_send_ads_to_moderation', { ad_ids: [1], confirm: true });
  assert.equal(r.isError, false);
  assert.equal(s.fetch.calls[0].body.method, 'moderate');
});

test('resume is blocked by default', async () => {
  const s = await connect(ENV, () => ({}));
  const r = await s.call('direct_resume_campaigns', { campaign_ids: [1], confirm: true });
  assert.ok(r.isError);
});

test('wordstat top requests: auth, folderId, numeric conversion', async () => {
  const { call, fetch } = await connect(ENV, () => ({
    json: { totalCount: '1200', results: [{ phrase: 'time tracker', count: '1000' }], associations: [{ phrase: 'timesheet', count: '50' }] },
  }));
  const r = await call('wordstat_top_requests', { phrase: 'time tracker', regions: [225], devices: ['DEVICE_ALL'] });
  assert.equal(r.data.totalCount, 1200);
  assert.equal(r.data.results[0].count, 1000);
  const req = fetch.calls[0];
  assert.equal(req.url, 'https://searchapi.api.cloud.yandex.net/v2/wordstat/topRequests');
  assert.equal(req.headers.Authorization, 'Api-Key key');
  assert.equal(req.body.folderId, 'b1gfolder');
  assert.deepEqual(req.body.regions, ['225']);
});

test('wordstat permission error gives a hint', async () => {
  const { call } = await connect(ENV, () => ({ status: 403, json: { code: 7, message: 'Permission denied' } }));
  const r = await call('wordstat_top_requests', { phrase: 'x' });
  assert.ok(r.isError);
  assert.match(r.text, /search-api.webSearch.user/);
});

test('wordstat collect keywords merges and filters', async () => {
  const { call } = await connect(ENV, (url, body) => ({
    json: {
      results:
        body.phrase === 'учет времени'
          ? [{ phrase: 'учет времени', count: '900' }, { phrase: 'учет времени скачать бесплатно', count: '300' }, { phrase: 'трекер времени', count: '100' }]
          : [{ phrase: 'трекер времени', count: '120' }, { phrase: 'трекер времени онлайн', count: '5' }],
    },
  }));
  const r = await call('wordstat_collect_keywords', { seeds: ['учет времени', 'трекер времени'], min_count: 10, exclude_words: ['бесплатно'] });
  assert.deepEqual(r.data.keywords.map((k) => [k.phrase, k.count]), [['учет времени', 900], ['трекер времени', 120]]);
  assert.deepEqual(r.data.keywords[1].seeds.sort(), ['трекер времени', 'учет времени']);
});

test('wordstat dynamics converts dates', async () => {
  const { call, fetch } = await connect(ENV, () => ({ json: { results: [{ date: '2026-01-01T00:00:00Z', count: '10', share: '0.001' }] } }));
  const r = await call('wordstat_dynamics', { phrase: 'x', from_date: '2026-01-01', to_date: '2026-03-31' });
  assert.equal(r.data[0].count, 10);
  assert.equal(fetch.calls[0].body.fromDate, '2026-01-01T00:00:00Z');
});

test('wordstat not configured', async () => {
  const { call } = await connect({ YANDEX_DIRECT_TOKEN: 't' }, () => ({}));
  const r = await call('wordstat_top_requests', { phrase: 'x' });
  assert.ok(r.isError);
  assert.match(r.text, /YANDEX_WORDSTAT_API_KEY/);
});

test('mergeKeywords keeps max count', () => {
  const m = mergeKeywords([{ seed: 'a', results: [{ phrase: 'X', count: 5 }] }, { seed: 'b', results: [{ phrase: 'x ', count: 9 }] }]);
  assert.equal(m.length, 1);
  assert.equal(m[0].count, 9);
});

test('network errors show the underlying cause', async () => {
  const { call } = await connect(ENV, () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.direct.yandex.com'), { code: 'ENOTFOUND' });
    throw err;
  });
  const r = await call('direct_check_connection');
  assert.ok(r.isError);
  assert.match(r.text, /ENOTFOUND/);
  assert.match(r.text, /VPN/);
});

test('huge ad IDs survive round-trip exactly', async () => {
  const big = '1929235356228824619';
  const handler = (url, body) => {
    if (body?.method === 'moderate') return { json: { result: { ModerateResults: [{ Id: 1 }] } } };
    return { json: { result: { Ads: [{ Id: 1 }] } } };
  };
  // Raw fetch that returns the big number unquoted, like Yandex does.
  const calls = [];
  const raw = async (url, init) => {
    calls.push(init.body);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => `{"result":{"AddResults":[{"Id":${big}}]}}` };
  };
  const server = createServer(loadConfig({ ...ENV, YANDEX_DIRECT_ALLOW_LAUNCH: 'true' }), { fetchImpl: raw });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = await client.callTool({ name: 'direct_create_sitelinks', arguments: { sitelinks: [{ title: 'a', href: 'https://e.com' }] } });
  assert.equal(JSON.parse(r.content[0].text).sitelinkSetId, big);
  await client.callTool({ name: 'direct_send_ads_to_moderation', arguments: { ad_ids: [big], confirm: true } });
  assert.ok(calls[1].includes(`"Ids":[${big}]`), calls[1]);
});
