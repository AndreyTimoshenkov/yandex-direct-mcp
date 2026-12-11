import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdtemp } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
    calls.push({ url, headers: init.headers, body, raw: init.body });
    const { status = 200, json, rawText, headers = {} } = handler(url, body) ?? {};
    return {
      ok: status < 400,
      status,
      headers: { get: (k) => headers[k] ?? null },
      text: async () => rawText ?? JSON.stringify(json ?? {}),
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

// ---------------------------------------------------------------- editing

const BIG_ID = '1929508107054024443';

// A tiny Direct account that applies updates, so before/after can be checked.
function account({ state = 'OFF', type = 'UNIFIED_CAMPAIGN', ignoreUpdates = false, fail } = {}) {
  const campaign = {
    Id: 1, Name: 'Old', Type: type, State: state, Status: 'DRAFT', NegativeKeywords: { Items: ['crm'] },
    UnifiedCampaign: {
      BiddingStrategy: {
        Search: {
          BiddingStrategyType: 'WB_MAXIMUM_CLICKS',
          PlacementTypes: { SearchResults: 'YES', ProductGallery: 'YES', DynamicPlaces: 'YES', Maps: 'YES', SearchOrganizationList: 'YES' },
          WbMaximumClicks: { WeeklySpendLimit: 1_000_000_000, BudgetType: 'WEEKLY_BUDGET', BidCeiling: null },
        },
        Network: { BiddingStrategyType: 'NETWORK_DEFAULT' },
      },
      Settings: [{ Option: 'ENABLE_COMPANY_INFO', Value: 'YES' }, { Option: 'ALTERNATIVE_TEXTS_ENABLED', Value: 'YES' }],
      CounterIds: null,
    },
  };
  const group = { Id: 22, Name: 'g', CampaignId: 1, RegionIds: [225], NegativeKeywords: null };
  const auto = {
    Id: 9, Keyword: '---autotargeting',
    AutotargetingSettings: {
      Categories: { Exact: 'YES', Narrow: 'YES', Alternative: 'YES', Accessory: 'YES', Broader: 'YES' },
      BrandOptions: { WithoutBrands: 'YES', WithAdvertiserBrand: 'YES', WithCompetitorsBrand: 'YES' },
    },
  };
  const ad = {
    Titles: [{ Title: 'Old title' }], Texts: [{ Text: 'Old text' }], Href: 'https://e.com', AdImages: { Items: [{ ImageHash: 'h1' }] }, SitelinkSetId: 7, DisplayUrlPath: null,
  };
  const handler = (url, body) => {
    const service = url.split('/').pop();
    if (body.method === 'get') {
      if (service === 'campaigns') return { json: { result: { Campaigns: [campaign] } } };
      if (service === 'adgroups') return { json: { result: { AdGroups: [group] } } };
      if (service === 'keywords') return { json: { result: { Keywords: [{ Id: 8, Keyword: 'x' }, auto] } } };
      return { rawText: `{"result":{"Ads":[{"Id":${BIG_ID},"CampaignId":1,"Type":"RESPONSIVE_AD","ResponsiveAd":${JSON.stringify(ad)}}]}}` };
    }
    if (fail === service) return { json: { result: { UpdateResults: [{ Errors: [{ Code: 5, Message: 'nope' }] }] } } };
    const item = Object.values(body.params)[0][0];
    if (!ignoreUpdates) {
      if (service === 'campaigns') {
        if (item.Name) campaign.Name = item.Name;
        if ('NegativeKeywords' in item) campaign.NegativeKeywords = item.NegativeKeywords;
        const { BiddingStrategy, Settings, CounterIds } = item.UnifiedCampaign ?? {};
        Object.assign(campaign.UnifiedCampaign.BiddingStrategy.Search, BiddingStrategy?.Search);
        for (const s of Settings ?? []) campaign.UnifiedCampaign.Settings.find((x) => x.Option === s.Option).Value = s.Value;
        if (CounterIds) campaign.UnifiedCampaign.CounterIds = CounterIds;
      }
      if (service === 'adgroups') Object.assign(group, item);
      if (service === 'keywords') for (const [k, v] of Object.entries(item.AutotargetingSettings)) Object.assign(auto.AutotargetingSettings[k], v);
      if (service === 'ads') {
        const r = item.ResponsiveAd;
        ad.Titles = r.Titles.map((Title) => ({ Title }));
        ad.Texts = r.Texts.map((Text) => ({ Text }));
        if (r.AdImageHashes) ad.AdImages = { Items: r.AdImageHashes.Items.map((ImageHash) => ({ ImageHash })) };
      }
    }
    return { json: { result: { UpdateResults: [{ Id: 1 }] } } };
  };
  return handler;
}

const updatesOf = (fetch) => fetch.calls.filter((c) => c.body.method === 'update');

test('long ad IDs survive listing, editing and moderation unrounded', async () => {
  const { call, fetch } = await connect({ ...ENV, YANDEX_DIRECT_ALLOW_LAUNCH: 'true' }, (url, body) =>
    body.method === 'moderate' ? { json: { result: { ModerateResults: [{ Id: 1 }] } } } : account()(url, body));
  const list = await call('direct_list_ads', { campaign_ids: [1] });
  assert.equal(list.data[0].Id, BIG_ID);
  await call('direct_update_ad', { ad_id: BIG_ID, titles: ['New'] });
  assert.ok(updatesOf(fetch)[0].raw.includes(`"Id":${BIG_ID},`));
  await call('direct_send_ads_to_moderation', { ad_ids: [BIG_ID], confirm: true });
  assert.ok(fetch.calls.at(-1).raw.includes(`"Ids":[${BIG_ID}]`));
  await call('direct_api_get', { service: 'ads', params: { SelectionCriteria: { Ids: [BIG_ID] } } });
  assert.ok(fetch.calls.at(-1).raw.includes(`"Ids":[${BIG_ID}]`));
});

test('a rounded long ID is refused', async () => {
  const { call, fetch } = await connect(ENV, account());
  const r = await call('direct_update_ad', { ad_id: Number(BIG_ID), titles: ['New'] });
  assert.ok(r.isError);
  assert.equal(fetch.calls.length, 0);
});

test('campaign types and ads are read through v501', async () => {
  const { call, fetch } = await connect(ENV, account());
  await call('direct_list_campaigns');
  await call('direct_list_ads', { campaign_ids: [1] });
  for (const c of fetch.calls) assert.match(c.url, /v501/);
});

test('update campaign sends only the given fields and reports before and after', async () => {
  const { call, fetch } = await connect(ENV, account());
  const r = await call('direct_update_campaign', { campaign_id: 1, placements: { maps: false, organization_list: false }, company_info: false, add_negative_keywords: ['crm', 'продажа'] });
  assert.equal(r.isError, false, r.text);
  const [req] = updatesOf(fetch);
  assert.match(req.url, /v501\/campaigns$/);
  const c = req.body.params.Campaigns[0];
  assert.deepEqual(c, {
    Id: 1,
    NegativeKeywords: { Items: ['crm', 'продажа'] },
    UnifiedCampaign: {
      Settings: [{ Option: 'ENABLE_COMPANY_INFO', Value: 'NO' }],
      BiddingStrategy: {
        Search: {
          BiddingStrategyType: 'WB_MAXIMUM_CLICKS',
          PlacementTypes: { SearchResults: 'YES', ProductGallery: 'YES', DynamicPlaces: 'YES', Maps: 'NO', SearchOrganizationList: 'NO' },
          WbMaximumClicks: { WeeklySpendLimit: 1_000_000_000 },
        },
      },
    },
  });
  assert.deepEqual(r.data.changed['placements.maps'], { before: true, after: false });
  assert.deepEqual(Object.keys(r.data.changed).sort(), ['company_info', 'negative_keywords', 'placements.maps', 'placements.organization_list']);
  assert.equal(r.data.notApplied, undefined);
});

test('update campaign budget: micro-units, and the cap still applies', async () => {
  const { call, fetch } = await connect({ ...ENV, YANDEX_DIRECT_MAX_WEEKLY_BUDGET: '5000' }, account());
  let r = await call('direct_update_campaign', { campaign_id: 1, weekly_budget: 6000 });
  assert.match(r.text, /above the limit/);
  assert.equal(fetch.calls.length, 0);
  r = await call('direct_update_campaign', { campaign_id: 1, weekly_budget: 2000 });
  assert.deepEqual(r.data.changed, { weekly_budget: { before: 1000, after: 2000 } });
  assert.equal(updatesOf(fetch)[0].body.params.Campaigns[0].UnifiedCampaign.BiddingStrategy.Search.WbMaximumClicks.WeeklySpendLimit, 2_000_000_000);
});

test('update campaign reports changes Yandex did not apply', async () => {
  const { call } = await connect(ENV, account({ ignoreUpdates: true }));
  const r = await call('direct_update_campaign', { campaign_id: 1, placements: { maps: false } });
  assert.deepEqual(r.data.notApplied, { 'placements.maps': { wanted: false, actual: true } });
});

test('editing anything in a running campaign needs launch permission and confirm', async () => {
  const edits = [
    ['direct_update_campaign', { campaign_id: 1, name: 'x' }],
    ['direct_update_ad_group', { ad_group_id: 22, name: 'x' }],
    ['direct_update_ad', { ad_id: BIG_ID, titles: ['x'] }],
  ];
  for (const [name, args] of edits) {
    let s = await connect(ENV, account({ state: 'ON' }));
    let r = await s.call(name, { ...args, confirm: true });
    assert.match(r.text, /YANDEX_DIRECT_ALLOW_LAUNCH/, name);
    assert.equal(updatesOf(s.fetch).length, 0);
    s = await connect({ ...ENV, YANDEX_DIRECT_ALLOW_LAUNCH: 'true' }, account({ state: 'ON' }));
    r = await s.call(name, args);
    assert.match(r.text, /confirm=true/, name);
    assert.equal(updatesOf(s.fetch).length, 0);
    r = await s.call(name, { ...args, confirm: true });
    assert.equal(r.isError, false, r.text);
  }
});

test('edits with nothing to change, conflicting lists, unknown switches or a classic campaign are refused', async () => {
  const { call, fetch } = await connect(ENV, account());
  assert.match((await call('direct_update_campaign', { campaign_id: 1 })).text, /Nothing to change/);
  assert.match((await call('direct_update_ad_group', { ad_group_id: 22 })).text, /Nothing to change/);
  assert.match((await call('direct_update_ad', { ad_id: BIG_ID })).text, /Nothing to change/);
  assert.match((await call('direct_update_campaign', { campaign_id: 1, negative_keywords: ['a'], add_negative_keywords: ['b'] })).text, /not both/);
  assert.ok((await call('direct_update_campaign', { campaign_id: 1, placements: { mapz: false } })).isError);
  assert.equal(updatesOf(fetch).length, 0);
  const classic = await connect(ENV, account({ type: 'TEXT_CAMPAIGN' }));
  assert.match((await classic.call('direct_update_campaign', { campaign_id: 1, name: 'x' })).text, /only UNIFIED_CAMPAIGN/);
});

test('update ad group: autotargeting goes to its keyword, the rest to the group', async () => {
  const { call, fetch } = await connect(ENV, account());
  const r = await call('direct_update_ad_group', { ad_group_id: 22, region_ids: [213], autotargeting: { broader: false, accessory: false }, autotargeting_brands: { competitor_brands: false } });
  assert.equal(r.isError, false, r.text);
  const [group, keyword] = updatesOf(fetch);
  assert.deepEqual(group.body.params.AdGroups[0], { Id: 22, RegionIds: [213] });
  assert.deepEqual(keyword.body.params.Keywords[0], {
    Id: 9, AutotargetingSettings: { Categories: { Accessory: 'NO', Broader: 'NO' }, BrandOptions: { WithCompetitorsBrand: 'NO' } },
  });
  assert.deepEqual(r.data.changed['autotargeting.broader'], { before: true, after: false });
  assert.equal(r.data.notApplied, undefined);
});

test('update ad group: one category must stay on, and half-done edits say so', async () => {
  let s = await connect(ENV, account());
  let r = await s.call('direct_update_ad_group', { ad_group_id: 22, autotargeting: { exact: false, narrow: false, alternative: false, accessory: false, broader: false } });
  assert.match(r.text, /must stay on/);
  assert.equal(updatesOf(s.fetch).length, 0);
  s = await connect(ENV, account({ fail: 'keywords' }));
  r = await s.call('direct_update_ad_group', { ad_group_id: 22, name: 'x', autotargeting: { broader: false } });
  assert.match(r.text, /group was updated, but its autotargeting was not/);
});

test('update ad keeps titles and texts that were not given', async () => {
  const { call, fetch } = await connect(ENV, account());
  const r = await call('direct_update_ad', { ad_id: BIG_ID, titles: ['A', 'B'], image_hashes: ['h1', 'h2'] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(updatesOf(fetch)[0].body.params.Ads[0].ResponsiveAd, { Titles: ['A', 'B'], Texts: ['Old text'], AdImageHashes: { Items: ['h1', 'h2'] } });
  assert.deepEqual(r.data.changed.titles, { before: ['Old title'], after: ['A', 'B'] });
});

test('update errors are surfaced', async () => {
  const { call } = await connect(ENV, account({ fail: 'ads' }));
  const r = await call('direct_update_ad', { ad_id: BIG_ID, titles: ['A'] });
  assert.match(r.text, /Not updated: 5: nope/);
});

// ---------------------------------------------------------------- account-wide weekly limit

const withLimit = { ...ENV, YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET: '5000' };

// An account holding campaigns with these weekly budgets; null = no weekly budget.
function campaigns(...budgets) {
  const list = budgets.map((b, i) => ({
    Id: i + 1, Name: `c${i + 1}`, Type: 'UNIFIED_CAMPAIGN', State: 'OFF',
    UnifiedCampaign: {
      BiddingStrategy: {
        Search: { BiddingStrategyType: 'WB_MAXIMUM_CLICKS', WbMaximumClicks: { WeeklySpendLimit: b == null ? null : b * 1e6, BidCeiling: null } },
        Network: { BiddingStrategyType: 'NETWORK_DEFAULT' },
      },
    },
  }));
  return (url, body) => {
    const { method, params } = body;
    if (method === 'get') {
      const ids = params.SelectionCriteria.Ids;
      return { json: { result: { Campaigns: ids ? list.filter((c) => ids.includes(c.Id)) : structuredClone(list) } } };
    }
    if (method === 'add') {
      list.push({ ...params.Campaigns[0], Id: list.length + 1 });
      return { json: { result: { AddResults: [{ Id: list.length }] } } };
    }
    if (method === 'update') {
      Object.assign(list.find((c) => c.Id === params.Campaigns[0].Id).UnifiedCampaign.BiddingStrategy.Search, params.Campaigns[0].UnifiedCampaign.BiddingStrategy.Search);
      return { json: { result: { UpdateResults: [{ Id: 1 }] } } };
    }
    return { json: { result: { ModerateResults: [{ Id: 1 }], ResumeResults: [{ Id: 1 }] } } };
  };
}

test('account limit: creating a campaign counts the others', async () => {
  const { call } = await connect(withLimit, campaigns(1000, 2000));
  assert.match((await call('direct_create_campaign', { name: 'x', weekly_budget: 2001 })).text, /would total 5001, above the account limit/);
  assert.equal((await call('direct_create_campaign', { name: 'x', weekly_budget: 2000 })).isError, false);
});

test('account limit: parallel creates cannot overshoot together', async () => {
  const { call } = await connect(withLimit, campaigns());
  const results = await Promise.all([1, 2, 3].map((n) => call('direct_create_campaign', { name: `x${n}`, weekly_budget: 2000 })));
  assert.deepEqual(results.map((r) => r.isError), [false, false, true]);
});

test('account limit: raising a budget is checked, lowering one never is', async () => {
  let { call } = await connect(withLimit, campaigns(2000, 2000));
  assert.match((await call('direct_update_campaign', { campaign_id: 1, weekly_budget: 3001 })).text, /would total 5001/);
  assert.equal((await call('direct_update_campaign', { campaign_id: 1, weekly_budget: 3000 })).isError, false);
  ({ call } = await connect(withLimit, campaigns(9000, 2000)));
  assert.equal((await call('direct_update_campaign', { campaign_id: 1, weekly_budget: 4000 })).isError, false);
});

test('account limit: launching is refused when already over', async () => {
  const env = { ...withLimit, YANDEX_DIRECT_ALLOW_LAUNCH: 'true' };
  let { call } = await connect(env, campaigns(3000, 3000));
  assert.match((await call('direct_send_ads_to_moderation', { ad_ids: [1], confirm: true })).text, /would total 6000/);
  assert.match((await call('direct_resume_campaigns', { campaign_ids: [1], confirm: true })).text, /would total 6000/);
  ({ call } = await connect(env, campaigns(3000, 2000)));
  assert.equal((await call('direct_send_ads_to_moderation', { ad_ids: [1], confirm: true })).isError, false);
});

test('account limit: a budget that cannot be read is refused', async () => {
  let { call } = await connect(withLimit, campaigns(1000, null));
  assert.match((await call('direct_create_campaign', { name: 'x', weekly_budget: 100 })).text, /no weekly budget on "c2" \(2\)/);
  ({ call } = await connect(withLimit, campaigns()));
  assert.match((await call('direct_create_campaign', { name: 'x', strategy: 'AVERAGE_CPC', average_cpc: 10 })).text, /weekly_budget is required/);
});

test('an unreadable spending limit stops the server instead of meaning no limit', () => {
  for (const bad of ['5 000', 'abc', '0', '-1']) {
    assert.throws(() => loadConfig({ YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET: bad }), /must be a positive number/);
  }
  assert.equal(loadConfig({ YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET: '' }).direct.maxAccountWeeklyBudget, undefined);
});

test('setup saves the account limit, keeps it on a rerun, and rejects nonsense', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'setup-'));
  const path = join(dir, 'config.json');
  const other = { mcpServers: { other: { command: 'x' } } };
  await writeFile(path, JSON.stringify(other));
  const script = fileURLToPath(new URL('../scripts/setup.js', import.meta.url));
  const offline = 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("offline")}';
  const run = (answers) =>
    spawnSync(process.execPath, ['--import', offline, script], { input: answers.join('\n') + '\n', env: { ...process.env, CLAUDE_CONFIG_PATH: path }, encoding: 'utf8' });
  const saved = async () => JSON.parse(await readFile(path, 'utf8'));

  assert.equal(run(['tok', 'login', '3000', '5 000', 'n']).status, 0);
  let cfg = await saved();
  assert.deepEqual(cfg.mcpServers['yandex-direct'].env, {
    YANDEX_DIRECT_TOKEN: 'tok', YANDEX_DIRECT_CLIENT_LOGIN: 'login', YANDEX_DIRECT_MAX_WEEKLY_BUDGET: '3000', YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET: '5000',
  });
  assert.deepEqual(cfg.mcpServers.other, other.mcpServers.other);

  assert.equal(run(['', '', '', '', '']).status, 0);
  cfg = await saved();
  assert.equal(cfg.mcpServers['yandex-direct'].env.YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET, '5000');

  assert.equal(run(['', '', '', 'lots', '']).status, 1);
  assert.deepEqual(await saved(), cfg);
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

test('IDs given as text reach Yandex as exact numbers in every tool', async () => {
  const { call, fetch } = await connect(ENV, () => ({ json: { result: { Keywords: [], AddResults: [{ Id: 1 }] } } }));
  await call('direct_list_keywords', { ad_group_ids: ['22', BIG_ID] });
  assert.ok(fetch.calls[0].raw.includes(`"AdGroupIds":[22,${BIG_ID}]`));
});
