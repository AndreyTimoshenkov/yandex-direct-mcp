import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DirectClient, YandexApiError, buildStrategy, toId } from './direct.js';
import { zId, registerEditTools } from './edit.js';
import { createAccountBudget } from './budget.js';
import { WordstatClient, DEVICES, mergeKeywords } from './wordstat.js';

const VERSION = '0.2.0';

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });

function wrap(fn) {
  return async (args) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      if (e instanceof YandexApiError || e?.name === 'ZodError') return fail(e.message);
      return fail(describeError(e));
    }
  };
}

// Network failures from fetch() hide the real reason in e.cause; surface it with a hint.
export function describeError(e) {
  const c = e?.cause;
  if (e?.message === 'fetch failed' || c) {
    const code = c?.code || c?.errno || '';
    const detail = [code, c?.message].filter(Boolean).join(' ');
    let hint = 'Check your internet connection, VPN or proxy.';
    if (/ENOTFOUND|EAI_AGAIN/.test(code)) hint = 'The Yandex host name could not be resolved: check internet/DNS, or turn the VPN off and try again.';
    else if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET/.test(code)) hint = 'The connection to Yandex was refused or dropped: a VPN, proxy or firewall is likely blocking it. Try with the VPN off.';
    else if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) hint = 'TLS certificate problem: a corporate proxy or antivirus may be intercepting HTTPS.';
    return `Network error reaching Yandex${detail ? ` (${detail})` : ''}. ${hint}`;
  }
  return `Unexpected error: ${e?.message || e}`;
}

const today = () => new Date().toISOString().slice(0, 10);

export function createServer(config, { fetchImpl = globalThis.fetch } = {}) {
  const direct = new DirectClient(config.direct, fetchImpl);
  const accountBudget = createAccountBudget(direct, config.direct.maxAccountWeeklyBudget);
  const wordstat = new WordstatClient(config.wordstat, fetchImpl);
  const server = new McpServer({ name: 'yandex-direct-mcp', version: VERSION });

  const tool = (name, description, inputSchema, handler, annotations = {}) =>
    server.registerTool(name, { description, inputSchema, annotations }, wrap(handler));

  const readOnly = { readOnlyHint: true };

  // Cache campaign types so ad groups/ads in unified campaigns go to the v501 endpoint.
  // Types are read through v501: v5 reports unified campaigns as TEXT_CAMPAIGN and combinatorial ads as TEXT_AD.
  const campaignTypeCache = new Map();
  async function campaignType(campaignId) {
    if (campaignTypeCache.has(campaignId)) return campaignTypeCache.get(campaignId);
    const r = await direct.call('campaigns', 'get', {
      SelectionCriteria: { Ids: [campaignId] },
      FieldNames: ['Id', 'Type'],
    }, { version: 'v501' });
    const t = r?.Campaigns?.[0]?.Type;
    if (!t) throw new YandexApiError(`Campaign ${campaignId} not found`);
    campaignTypeCache.set(campaignId, t);
    return t;
  }
  async function versionForCampaign(campaignId) {
    return (await campaignType(campaignId)) === 'UNIFIED_CAMPAIGN' ? 'v501' : 'v5';
  }
  async function versionForAdGroup(adGroupId) {
    const r = await direct.call('adgroups', 'get', {
      SelectionCriteria: { Ids: [adGroupId] },
      FieldNames: ['Id', 'CampaignId'],
    });
    const g = r?.AdGroups?.[0];
    if (!g) throw new YandexApiError(`Ad group ${adGroupId} not found`);
    return versionForCampaign(g.CampaignId);
  }

  function requireLaunch(confirm, what) {
    if (!config.direct.allowLaunch) {
      throw new YandexApiError(
        `Blocked: ${what} can start spending money, so it is disabled. ` +
          'To allow it, set YANDEX_DIRECT_ALLOW_LAUNCH=true in the MCP server settings and restart.',
      );
    }
    if (confirm !== true) {
      throw new YandexApiError(`Blocked: ${what} needs confirm=true. Ask the user to confirm first.`);
    }
  }

  // ---------------------------------------------------------------- Direct: account

  tool(
    'direct_check_connection',
    'Check the Yandex Direct token works. Returns the account login, currency, safety settings and API points left.',
    {},
    async () => {
      const r = await direct.call('clients', 'get', { FieldNames: ['Login', 'Currency', 'ClientId'] });
      return {
        account: r?.Clients?.[0],
        agencyClientLogin: config.direct.clientLogin || null,
        launchAllowed: config.direct.allowLaunch,
        maxWeeklyBudget: config.direct.maxWeeklyBudget ?? null,
        maxAccountWeeklyBudget: config.direct.maxAccountWeeklyBudget ?? null,
        apiUnits: direct.lastUnits,
      };
    },
    readOnly,
  );

  tool(
    'direct_find_regions',
    'Find Yandex region IDs by name (e.g. "Moscow", "Россия"). Use the IDs in ad groups.',
    { query: z.string().min(2).describe('Part of the region name, in Russian or English') },
    async ({ query }) => {
      const r = await direct.call('dictionaries', 'get', { DictionaryNames: ['GeoRegions'] });
      const q = query.toLowerCase();
      return (r?.GeoRegions || [])
        .filter((g) => g.GeoRegionName?.toLowerCase().includes(q))
        .slice(0, 50)
        .map((g) => ({ id: g.GeoRegionId, name: g.GeoRegionName, type: g.GeoRegionType, parentId: g.ParentId }));
    },
    readOnly,
  );

  // ---------------------------------------------------------------- Direct: campaigns

  tool(
    'direct_list_campaigns',
    'List campaigns in the account with their state and status.',
    {
      ids: z.array(zId).optional().describe('Only these campaign IDs'),
      states: z.array(z.enum(['ON', 'OFF', 'SUSPENDED', 'ENDED', 'CONVERTED', 'ARCHIVED'])).optional(),
    },
    async ({ ids, states }) => {
      const sc = {};
      if (ids?.length) sc.Ids = ids;
      if (states?.length) sc.States = states;
      const r = await direct.call('campaigns', 'get', {
        SelectionCriteria: sc,
        FieldNames: ['Id', 'Name', 'Type', 'State', 'Status', 'StatusPayment', 'StartDate', 'EndDate', 'Currency'],
      }, { version: 'v501' });
      return r?.Campaigns || [];
    },
    readOnly,
  );

  tool(
    'direct_create_campaign',
    'Create a campaign. It is created without any approved ads, so it does not show or spend until ads are sent to moderation and the account has funds. ' +
      'Amounts are in the account currency (e.g. rubles), not micro-units. Default type is UNIFIED (Unified Performance Campaign, the current Yandex default); TEXT creates a classic text campaign.',
    {
      name: z.string().min(1).max(255),
      type: z.enum(['UNIFIED', 'TEXT']).default('UNIFIED'),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, default today'),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      strategy: z
        .enum(['WB_MAXIMUM_CLICKS', 'WB_MAXIMUM_CONVERSION_RATE', 'AVERAGE_CPC', 'AVERAGE_CPA'])
        .default('WB_MAXIMUM_CLICKS')
        .describe('Automatic bidding strategy. WB_MAXIMUM_CLICKS = max clicks within a weekly budget.'),
      weekly_budget: z.number().positive().optional().describe('Weekly spend limit in account currency (required for WB_* strategies)'),
      average_cpc: z.number().positive().optional().describe('Target average cost per click (AVERAGE_CPC)'),
      average_cpa: z.number().positive().optional().describe('Target cost per conversion (AVERAGE_CPA)'),
      goal_id: z.number().int().optional().describe('Metrica goal ID (conversion strategies)'),
      show_in_network: z.boolean().default(true).describe('Also show in the Yandex Advertising Network (sites and apps)'),
      negative_keywords: z.array(z.string()).optional().describe('Campaign-wide negative keywords, without the leading minus'),
      metrica_counter_ids: z.array(z.number().int()).optional(),
    },
    async (a) => {
      if (a.strategy.startsWith('WB_') && !a.weekly_budget) throw new YandexApiError('weekly_budget is required for this strategy');
      if (a.strategy === 'AVERAGE_CPC' && !a.average_cpc) throw new YandexApiError('average_cpc is required for AVERAGE_CPC');
      if (a.strategy === 'AVERAGE_CPA' && (!a.average_cpa || !a.goal_id)) throw new YandexApiError('average_cpa and goal_id are required for AVERAGE_CPA');
      if (a.strategy === 'WB_MAXIMUM_CONVERSION_RATE' && !a.goal_id) throw new YandexApiError('goal_id is required for WB_MAXIMUM_CONVERSION_RATE');
      const cap = config.direct.maxWeeklyBudget;
      if (cap != null && a.weekly_budget > cap) {
        throw new YandexApiError(`weekly_budget ${a.weekly_budget} is above the limit set in YANDEX_DIRECT_MAX_WEEKLY_BUDGET (${cap}).`);
      }

      const block = {
        BiddingStrategy: buildStrategy({
          strategy: a.strategy,
          weeklyBudget: a.weekly_budget,
          averageCpc: a.average_cpc,
          averageCpa: a.average_cpa,
          goalId: a.goal_id,
          network: a.show_in_network,
          campaignType: a.type,
        }),
      };
      if (a.metrica_counter_ids?.length) block.CounterIds = { Items: a.metrica_counter_ids };

      const campaign = {
        Name: a.name,
        StartDate: a.start_date || today(),
        ...(a.end_date ? { EndDate: a.end_date } : {}),
        ...(a.negative_keywords?.length ? { NegativeKeywords: { Items: a.negative_keywords } } : {}),
        [a.type === 'TEXT' ? 'TextCampaign' : 'UnifiedCampaign']: block,
      };
      const version = a.type === 'UNIFIED' ? 'v501' : 'v5';
      const r = await accountBudget.guarded({ amount: a.weekly_budget }, () => direct.call('campaigns', 'add', { Campaigns: [campaign] }, { version }));
      const res = DirectClient.splitResults(r?.AddResults);
      if (res.failed.length) throw new YandexApiError(`Campaign not created: ${res.failed[0].errors.join('; ')}`);
      const id = res.ok[0].id;
      campaignTypeCache.set(id, a.type === 'UNIFIED' ? 'UNIFIED_CAMPAIGN' : 'TEXT_CAMPAIGN');
      return { campaignId: id, warnings: res.ok[0].warnings, note: 'Created as a draft. Nothing is shown or charged until ads pass moderation.' };
    },
  );

  tool(
    'direct_suspend_campaigns',
    'Pause (suspend) campaigns. Safe: stops spending.',
    { campaign_ids: z.array(zId).min(1) },
    async ({ campaign_ids }) => {
      const r = await direct.call('campaigns', 'suspend', { SelectionCriteria: { Ids: campaign_ids } });
      return DirectClient.splitResults(r?.SuspendResults);
    },
  );

  tool(
    'direct_resume_campaigns',
    'Resume suspended campaigns. This can start spending money: only call after the user explicitly confirms, and only works when YANDEX_DIRECT_ALLOW_LAUNCH=true.',
    { campaign_ids: z.array(zId).min(1), confirm: z.boolean().optional() },
    async ({ campaign_ids, confirm }) => {
      requireLaunch(confirm, 'resuming campaigns');
      const r = await accountBudget.guarded({}, () => direct.call('campaigns', 'resume', { SelectionCriteria: { Ids: campaign_ids } }));
      return DirectClient.splitResults(r?.ResumeResults);
    },
    { destructiveHint: true },
  );

  // ---------------------------------------------------------------- Direct: ad groups & keywords

  tool(
    'direct_list_ad_groups',
    'List ad groups in campaigns.',
    { campaign_ids: z.array(zId).min(1) },
    async ({ campaign_ids }) => {
      const r = await direct.call('adgroups', 'get', {
        SelectionCriteria: { CampaignIds: campaign_ids },
        FieldNames: ['Id', 'Name', 'CampaignId', 'Status', 'Type', 'RegionIds'],
      });
      return r?.AdGroups || [];
    },
    readOnly,
  );

  tool(
    'direct_create_ad_group',
    'Create an ad group in a campaign. Region IDs come from direct_find_regions (0 = all regions, 225 = Russia, 213 = Moscow).',
    {
      campaign_id: zId,
      name: z.string().min(1).max(255),
      region_ids: z.array(z.number().int()).min(1),
      negative_keywords: z.array(z.string()).optional(),
    },
    async (a) => {
      const version = await versionForCampaign(a.campaign_id);
      const group = {
        Name: a.name,
        CampaignId: a.campaign_id,
        RegionIds: a.region_ids,
        ...(a.negative_keywords?.length ? { NegativeKeywords: { Items: a.negative_keywords } } : {}),
        ...(version === 'v501' ? { UnifiedAdGroup: { OfferRetargeting: 'NO' } } : {}),
      };
      const r = await direct.call('adgroups', 'add', { AdGroups: [group] }, { version });
      const res = DirectClient.splitResults(r?.AddResults);
      if (res.failed.length) throw new YandexApiError(`Ad group not created: ${res.failed[0].errors.join('; ')}`);
      return { adGroupId: res.ok[0].id, warnings: res.ok[0].warnings };
    },
  );

  tool(
    'direct_add_keywords',
    'Add keywords (search phrases) to an ad group. Up to 200 per group. Use Yandex operators if needed: "quotes", !exact, +stopword, -negative.',
    {
      ad_group_id: zId,
      keywords: z.array(z.string().min(1).max(4096)).min(1).max(200),
    },
    async ({ ad_group_id, keywords }) => {
      const r = await direct.call('keywords', 'add', {
        Keywords: keywords.map((k) => ({ AdGroupId: ad_group_id, Keyword: k })),
      });
      const res = DirectClient.splitResults(r?.AddResults);
      return {
        added: res.ok.map((x) => ({ keyword: keywords[x.index], id: x.id, warnings: x.warnings })),
        failed: res.failed.map((x) => ({ keyword: keywords[x.index], errors: x.errors })),
      };
    },
  );

  tool(
    'direct_list_keywords',
    'List keywords in ad groups.',
    { ad_group_ids: z.array(zId).min(1) },
    async ({ ad_group_ids }) => {
      const r = await direct.call('keywords', 'get', {
        SelectionCriteria: { AdGroupIds: ad_group_ids },
        FieldNames: ['Id', 'Keyword', 'AdGroupId', 'State', 'Status'],
      });
      return r?.Keywords || [];
    },
    readOnly,
  );

  // ---------------------------------------------------------------- Direct: creatives

  tool(
    'direct_upload_image',
    'Upload an image to the ad account image library and get its AdImageHash for ads. Give exactly one of file_path (on this computer), url, or base64. ' +
      'JPG/PNG/GIF up to 10 MB. For text ads use 1:1 to 4:3 (min 450 px per side) or 16:9 wide (min 1080x607).',
    {
      file_path: z.string().optional(),
      url: z.string().url().optional(),
      base64: z.string().optional(),
      name: z.string().max(255).optional(),
    },
    async ({ file_path, url, base64, name }) => {
      const given = [file_path, url, base64].filter(Boolean).length;
      if (given !== 1) throw new YandexApiError('Give exactly one of file_path, url or base64.');
      let data = base64;
      let imgName = name;
      if (file_path) {
        data = (await readFile(file_path)).toString('base64');
        imgName ||= basename(file_path);
      } else if (url) {
        const res = await fetchImpl(url);
        if (!res.ok) throw new YandexApiError(`Could not download image: HTTP ${res.status}`);
        data = Buffer.from(await res.arrayBuffer()).toString('base64');
        imgName ||= basename(new URL(url).pathname) || 'image';
      }
      if (Buffer.byteLength(data, 'base64') > 10 * 1024 * 1024) throw new YandexApiError('Image is larger than 10 MB.');
      const r = await direct.call('adimages', 'add', { AdImages: [{ ImageData: data, Name: (imgName || 'image').slice(0, 255) }] });
      const item = r?.AddResults?.[0];
      if (item?.Errors?.length) throw new YandexApiError(`Image rejected: ${item.Errors.map((e) => `${e.Code}: ${e.Message} ${e.Details || ''}`).join('; ')}`);
      const hash = item?.AdImageHash;
      let info;
      try {
        const g = await direct.call('adimages', 'get', {
          SelectionCriteria: { AdImageHashes: [hash] },
          FieldNames: ['AdImageHash', 'Name', 'Type', 'OriginalUrl'],
        });
        info = g?.AdImages?.[0];
      } catch {
        /* info is optional */
      }
      return { adImageHash: hash, type: info?.Type, name: info?.Name, url: info?.OriginalUrl };
    },
  );

  tool(
    'direct_list_images',
    'List images in the ad account image library.',
    {},
    async () => {
      const r = await direct.call('adimages', 'get', {
        SelectionCriteria: {},
        FieldNames: ['AdImageHash', 'Name', 'Type', 'Associated', 'OriginalUrl'],
      });
      return r?.AdImages || [];
    },
    readOnly,
  );

  tool(
    'direct_create_sitelinks',
    'Create a set of sitelinks (2-8 extra links under the ad). Returns a SitelinkSetId to pass to direct_create_text_ad.',
    {
      sitelinks: z
        .array(
          z.object({
            title: z.string().min(1).max(30),
            href: z.string().url(),
            description: z.string().max(60).optional(),
          }),
        )
        .min(1)
        .max(8),
    },
    async ({ sitelinks }) => {
      const r = await direct.call('sitelinks', 'add', {
        SitelinksSets: [
          { Sitelinks: sitelinks.map((s) => ({ Title: s.title, Href: s.href, ...(s.description ? { Description: s.description } : {}) })) },
        ],
      });
      const res = DirectClient.splitResults(r?.AddResults);
      if (res.failed.length) throw new YandexApiError(`Sitelinks not created: ${res.failed[0].errors.join('; ')}`);
      return { sitelinkSetId: res.ok[0].id };
    },
  );

  tool(
    'direct_create_text_ad',
    'Create a text ad (optionally with an image) in an ad group. The ad is saved as a DRAFT and is not shown until sent to moderation. ' +
      'Limits: title 56 chars, title2 30, text 81, max ~22 chars per word. Note: Yandex now converts new text ads into combinatorial (responsive) ads and merges title2 into title. ' +
      'Ad IDs are returned as strings when they are too long for JSON numbers; pass them back as strings.',
    {
      ad_group_id: zId,
      title: z.string().min(1).max(56),
      title2: z.string().max(30).optional(),
      text: z.string().min(1).max(81),
      href: z.string().url().describe('Landing page URL, can include UTM tags'),
      display_url_path: z.string().max(20).optional(),
      image_hash: z.string().optional().describe('AdImageHash from direct_upload_image'),
      sitelink_set_id: zId.optional(),
    },
    async (a) => {
      const version = await versionForAdGroup(a.ad_group_id);
      const ad = {
        AdGroupId: a.ad_group_id,
        TextAd: {
          Title: a.title,
          Text: a.text,
          Href: a.href,
          Mobile: 'NO',
          ...(a.title2 ? { Title2: a.title2 } : {}),
          ...(a.display_url_path ? { DisplayUrlPath: a.display_url_path } : {}),
          ...(a.image_hash ? { AdImageHash: a.image_hash } : {}),
          ...(a.sitelink_set_id ? { SitelinkSetId: a.sitelink_set_id } : {}),
        },
      };
      const r = await direct.call('ads', 'add', { Ads: [ad] }, { version });
      const res = DirectClient.splitResults(r?.AddResults);
      if (res.failed.length) throw new YandexApiError(`Ad not created: ${res.failed[0].errors.join('; ')}`);
      return { adId: res.ok[0].id, warnings: res.ok[0].warnings, status: 'DRAFT' };
    },
  );

  tool(
    'direct_list_ads',
    'List ads in ad groups or campaigns, with moderation status.',
    {
      ad_group_ids: z.array(zId).optional(),
      campaign_ids: z.array(zId).optional(),
    },
    async ({ ad_group_ids, campaign_ids }) => {
      if (!ad_group_ids?.length && !campaign_ids?.length) throw new YandexApiError('Give ad_group_ids or campaign_ids.');
      const sc = {};
      if (ad_group_ids?.length) sc.AdGroupIds = ad_group_ids;
      if (campaign_ids?.length) sc.CampaignIds = campaign_ids;
      const r = await direct.call('ads', 'get', {
        SelectionCriteria: sc,
        FieldNames: ['Id', 'AdGroupId', 'CampaignId', 'State', 'Status', 'StatusClarification', 'Type'],
        TextAdFieldNames: ['Title', 'Title2', 'Text', 'Href', 'AdImageHash'],
        ResponsiveAdFieldNames: ['Titles', 'Texts', 'Href', 'AdImages', 'SitelinkSetId', 'DisplayUrlPath'],
      }, { version: 'v501' });
      return r?.Ads || [];
    },
    readOnly,
  );

  tool(
    'direct_send_ads_to_moderation',
    'Send draft ads to Yandex moderation. Once approved they start showing and spending money. Only call after the user explicitly confirms; works only when YANDEX_DIRECT_ALLOW_LAUNCH=true.',
    { ad_ids: z.array(zId).min(1), confirm: z.boolean().optional() },
    async ({ ad_ids, confirm }) => {
      requireLaunch(confirm, 'sending ads to moderation');
      const r = await accountBudget.guarded({}, () => direct.call('ads', 'moderate', { SelectionCriteria: { Ids: ad_ids } }));
      return DirectClient.splitResults(r?.ModerateResults);
    },
    { destructiveHint: true },
  );

  tool(
    'direct_api_get',
    'Read-only escape hatch: call the "get" method of any Direct API service (e.g. "bidmodifiers", "adextensions", "feeds") with raw params.',
    {
      service: z.string().regex(/^[a-z]+$/),
      params: z.record(z.string(), z.any()).describe('Raw params, e.g. {"SelectionCriteria":{...},"FieldNames":[...]}'),
      version: z.enum(['v5', 'v501']).default('v5'),
    },
    async ({ service, params, version }) => {
      const sc = params.SelectionCriteria;
      // Long IDs arrive as strings, as our own tools print them.
      const ids = Object.entries(sc ?? {}).filter(([k, v]) => k.endsWith('Ids') && Array.isArray(v));
      const fixed = Object.fromEntries(ids.map(([k, v]) => [k, v.map((id) => (/^\d{1,19}$/.test(id) ? toId(id) : id))]));
      return direct.call(service, 'get', sc ? { ...params, SelectionCriteria: { ...sc, ...fixed } } : params, { version });
    },
    readOnly,
  );

  registerEditTools({ tool, direct, config, requireLaunch, accountBudget });

  // ---------------------------------------------------------------- Wordstat

  const devices = z.array(z.enum(DEVICES)).max(3).optional();
  const regions = z.array(z.number().int()).max(100).optional().describe('Region IDs (same IDs as Direct, e.g. 225 Russia, 213 Moscow)');

  tool(
    'wordstat_top_requests',
    'Yandex Wordstat: the most popular search queries containing a phrase, with monthly counts, plus related queries ("associations").',
    {
      phrase: z.string().min(1).max(400),
      num_phrases: z.number().int().min(1).max(2000).default(50),
      regions,
      devices,
    },
    async ({ phrase, num_phrases, regions: r, devices: d }) => wordstat.topRequests({ phrase, numPhrases: num_phrases, regions: r, devices: d }),
    readOnly,
  );

  tool(
    'wordstat_collect_keywords',
    'Collect a keyword list for a campaign: runs Wordstat for several seed phrases, merges and de-duplicates results, drops low-volume and excluded words, and sorts by volume.',
    {
      seeds: z.array(z.string().min(1).max(400)).min(1).max(30),
      num_phrases: z.number().int().min(1).max(2000).default(100),
      min_count: z.number().int().min(0).default(0).describe('Drop phrases with fewer monthly searches'),
      exclude_words: z.array(z.string()).optional().describe('Drop phrases containing any of these (e.g. "free", "скачать")'),
      include_associations: z.boolean().default(false),
      regions,
      devices,
    },
    async (a) => {
      const batches = [];
      const errors = [];
      for (const seed of a.seeds) {
        try {
          const r = await wordstat.topRequests({ phrase: seed, numPhrases: a.num_phrases, regions: a.regions, devices: a.devices });
          batches.push({ seed, results: a.include_associations ? [...r.results, ...r.associations] : r.results });
        } catch (e) {
          errors.push({ seed, error: e.message });
        }
      }
      if (!batches.length && errors.length) throw new YandexApiError(errors[0].error);
      const keywords = mergeKeywords(batches, { minCount: a.min_count, exclude: a.exclude_words || [] });
      return { total: keywords.length, keywords, errors };
    },
    readOnly,
  );

  tool(
    'wordstat_dynamics',
    'Yandex Wordstat: search volume of a phrase over time (seasonality).',
    {
      phrase: z.string().min(1).max(400),
      period: z.enum(['PERIOD_MONTHLY', 'PERIOD_WEEKLY', 'PERIOD_DAILY']).default('PERIOD_MONTHLY'),
      from_date: z.string().describe('YYYY-MM-DD'),
      to_date: z.string().optional().describe('YYYY-MM-DD; for monthly must be the last day of a month, for weekly the last day of a week'),
      regions,
      devices,
    },
    async (a) => wordstat.dynamics({ phrase: a.phrase, period: a.period, fromDate: a.from_date, toDate: a.to_date, regions: a.regions, devices: a.devices }),
    readOnly,
  );

  tool(
    'wordstat_regions',
    'Yandex Wordstat: where a phrase is searched, by region, with affinity index (100 = average interest).',
    {
      phrase: z.string().min(1).max(400),
      region_level: z.enum(['REGION_ALL', 'REGION_CITIES', 'REGION_REGIONS']).default('REGION_ALL'),
      devices,
      limit: z.number().int().min(1).max(500).default(30),
    },
    async (a) => (await wordstat.regions({ phrase: a.phrase, region: a.region_level, devices: a.devices })).sort((x, y) => y.count - x.count).slice(0, a.limit),
    readOnly,
  );

  tool(
    'wordstat_find_region',
    'Find Wordstat region IDs by name.',
    { query: z.string().min(2) },
    async ({ query }) => {
      const q = query.toLowerCase();
      const out = [];
      const walk = (nodes, path) => {
        for (const n of nodes || []) {
          const p = [...path, n.label];
          if (n.label?.toLowerCase().includes(q)) out.push({ id: n.id, name: n.label, path: p.join(' / ') });
          walk(n.children, p);
        }
      };
      walk(await wordstat.regionsTree(), []);
      return out.slice(0, 50);
    },
    readOnly,
  );

  return server;
}

