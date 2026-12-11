// Tools that edit existing Unified campaigns, their ad groups and combinatorial ads.
import { z } from 'zod';
import { DirectClient, YandexApiError, toId, toMicros, fromMicros } from './direct.js';

const V501 = { version: 'v501' };
const PLACEMENTS = {
  search_results: 'SearchResults',
  product_gallery: 'ProductGallery',
  dynamic_places: 'DynamicPlaces',
  maps: 'Maps',
  organization_list: 'SearchOrganizationList',
};
const SETTINGS = { company_info: 'ENABLE_COMPANY_INFO', personalization: 'ALTERNATIVE_TEXTS_ENABLED' };
const CATEGORIES = { exact: 'Exact', narrow: 'Narrow', alternative: 'Alternative', accessory: 'Accessory', broader: 'Broader' };
const BRANDS = { without_brands: 'WithoutBrands', own_brand: 'WithAdvertiserBrand', competitor_brands: 'WithCompetitorsBrand' };
const WEEKLY_BLOCK = {
  WB_MAXIMUM_CLICKS: 'WbMaximumClicks',
  WB_MAXIMUM_CONVERSION_RATE: 'WbMaximumConversionRate',
  AVERAGE_CPC: 'AverageCpc',
  AVERAGE_CPA: 'AverageCpa',
};

const yesNo = (v) => (v ? 'YES' : 'NO');
const isYes = (v) => (v == null ? null : v === 'YES');
const given = (obj) => Object.entries(obj ?? {}).filter(([, v]) => v !== undefined);
const pick = (map, obj) => Object.fromEntries(given(obj).map(([k, v]) => [map[k], yesNo(v)]));
const read = (map, obj) => Object.fromEntries(Object.entries(map).map(([k, apiName]) => [k, isYes(obj?.[apiName])]));
const switches = (map) => z.object(Object.fromEntries(Object.keys(map).map((k) => [k, z.boolean().optional()]))).strict().optional();
const items = (list) => (list.length ? { Items: list } : null);

export const idSchema = z
  .union([z.number().int().positive(), z.string().regex(/^\d{1,19}$/)])
  .describe('ID; pass long ad IDs as a string, exactly as listed');

/** For tools that send the ID straight on: long IDs become BigInt, so they reach Yandex exact. */
export const zId = idSchema.transform(toId);

const negatives = {
  negative_keywords: z.array(z.string().min(1)).optional().describe('Replaces the whole list, without leading minuses; [] clears it'),
  add_negative_keywords: z.array(z.string().min(1)).optional().describe('Adds to the current list instead of replacing it'),
};

const confirm = z.boolean().optional().describe('Only for running campaigns, after the user explicitly confirms');

export function mergeNegatives(args, current) {
  if (args.negative_keywords && args.add_negative_keywords) {
    throw new YandexApiError('Give negative_keywords or add_negative_keywords, not both.');
  }
  if (args.negative_keywords) return [...new Set(args.negative_keywords)];
  if (args.add_negative_keywords) return [...new Set([...current, ...args.add_negative_keywords])];
  return undefined;
}

/** Fields that differ, plus any the caller asked for that Yandex did not apply. */
export function compare(before, after, wanted) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const changed = {};
  for (const k of Object.keys(after)) if (!same(before[k], after[k])) changed[k] = { before: before[k], after: after[k] };
  const notApplied = {};
  for (const [k, v] of Object.entries(wanted)) if (!same(v, after[k])) notApplied[k] = { wanted: v, actual: after[k] };
  return { changed, ...(Object.keys(notApplied).length ? { notApplied } : {}) };
}

// Object switches are compared one by one, as "placements.maps".
const flat = (prefix, obj) => Object.fromEntries(given(obj).map(([k, v]) => [`${prefix}.${k}`, v]));
const sorted = (list) => [...list].sort();

export function registerEditTools({ tool, direct, config, requireLaunch, accountBudget }) {
  const guard = (campaign, confirmed) => {
    if (campaign.State === 'ON') requireLaunch(confirmed, `editing the running campaign ${campaign.Id}`);
  };

  async function update(service, key, item) {
    const r = await direct.call(service, 'update', { [key]: [item] }, V501);
    const res = DirectClient.splitResults(r?.UpdateResults);
    if (res.failed.length) throw new YandexApiError(`Not updated: ${res.failed[0].errors.join('; ')}`);
    return res.ok[0]?.warnings ?? [];
  }

  async function getOne(service, key, label, id, params) {
    const r = await direct.call(service, 'get', { SelectionCriteria: { Ids: [toId(id)] }, ...params }, V501);
    const found = r?.[key]?.[0];
    if (!found) throw new YandexApiError(`${label} ${id} not found`);
    return found;
  }

  async function getCampaign(id) {
    const c = await getOne('campaigns', 'Campaigns', 'Campaign', id, {
      FieldNames: ['Id', 'Name', 'Type', 'State', 'Status', 'NegativeKeywords'],
      UnifiedCampaignFieldNames: ['BiddingStrategy', 'Settings', 'CounterIds'],
      UnifiedCampaignSearchStrategyPlacementTypesFieldNames: Object.values(PLACEMENTS),
    });
    if (c.Type !== 'UNIFIED_CAMPAIGN') throw new YandexApiError(`Campaign ${id} is ${c.Type}; only UNIFIED_CAMPAIGN can be edited.`);
    return c;
  }

  function campaignView(c) {
    const u = c.UnifiedCampaign ?? {};
    const search = u.BiddingStrategy?.Search;
    const limit = search?.[WEEKLY_BLOCK[search?.BiddingStrategyType]]?.WeeklySpendLimit;
    const setting = Object.fromEntries((u.Settings ?? []).map((s) => [s.Option, s.Value]));
    return {
      name: c.Name,
      weekly_budget: fromMicros(limit) ?? null,
      negative_keywords: c.NegativeKeywords?.Items ?? [],
      metrica_counter_ids: sorted(u.CounterIds?.Items ?? []),
      ...read(SETTINGS, setting),
      ...flat('placements', read(PLACEMENTS, search?.PlacementTypes)),
    };
  }

  tool(
    'direct_update_campaign',
    'Edit a Unified campaign: only the fields given change. Returns each changed field before and after. ' +
      'Never launches anything; a running campaign is refused unless launching is allowed and the user confirms.',
    {
      campaign_id: idSchema,
      name: z.string().min(1).max(255).optional(),
      weekly_budget: z.number().positive().optional().describe('Weekly spend limit in account currency'),
      ...negatives,
      metrica_counter_ids: z.array(z.number().int()).optional().describe('Replaces the linked Metrica counters'),
      placements: switches(PLACEMENTS).describe('Where on Yandex search ads may show: true = on, false = off'),
      company_info: z.boolean().optional().describe('Show the organization details from Yandex Business'),
      personalization: z.boolean().optional().describe('Let Yandex rewrite ad titles and texts to match the query'),
      confirm,
    },
    async (a) => {
      const cap = config.direct.maxWeeklyBudget;
      if (cap != null && a.weekly_budget > cap) {
        throw new YandexApiError(`weekly_budget ${a.weekly_budget} is above the limit set in YANDEX_DIRECT_MAX_WEEKLY_BUDGET (${cap}).`);
      }
      const current = await getCampaign(a.campaign_id);
      guard(current, a.confirm);
      const before = campaignView(current);
      const wanted = {};
      const item = { Id: toId(a.campaign_id) };
      const unified = {};

      if (a.name !== undefined) item.Name = wanted.name = a.name;
      const negative = mergeNegatives(a, before.negative_keywords);
      if (negative) item.NegativeKeywords = items(negative);
      if (a.metrica_counter_ids) {
        unified.CounterIds = items(a.metrica_counter_ids);
        wanted.metrica_counter_ids = sorted(a.metrica_counter_ids);
      }

      const settings = given({ company_info: a.company_info, personalization: a.personalization });
      if (settings.length) {
        unified.Settings = settings.map(([k, v]) => ({ Option: SETTINGS[k], Value: yesNo(v) }));
        Object.assign(wanted, Object.fromEntries(settings));
      }

      const placements = pick(PLACEMENTS, a.placements);
      if (a.weekly_budget !== undefined || Object.keys(placements).length) {
        const type = current.UnifiedCampaign?.BiddingStrategy?.Search?.BiddingStrategyType;
        if (!type || type === 'SERVING_OFF') throw new YandexApiError('This campaign does not show on search, so its budget and placements cannot be edited here.');
        const search = { BiddingStrategyType: type };
        const block = WEEKLY_BLOCK[type];
        // Yandex rejects a strategy update without the strategy's own settings, so resend the current ones.
        if (block) {
          const { BudgetType, ...settings } = current.UnifiedCampaign.BiddingStrategy.Search[block] ?? {};
          search[block] = Object.fromEntries(Object.entries(settings).filter(([, v]) => v != null));
        }
        if (a.weekly_budget !== undefined) {
          if (!block) throw new YandexApiError(`Changing the weekly budget of a ${type} strategy is not supported.`);
          if (current.UnifiedCampaign.BiddingStrategy.Search[block]?.BudgetType === 'CUSTOM_PERIOD_BUDGET') {
            throw new YandexApiError('This campaign has a budget for a fixed period, not a weekly one.');
          }
          search[block].WeeklySpendLimit = toMicros(a.weekly_budget);
          wanted.weekly_budget = a.weekly_budget;
        }
        if (Object.keys(placements).length) {
          search.PlacementTypes = { ...current.UnifiedCampaign.BiddingStrategy.Search.PlacementTypes, ...placements };
          Object.assign(wanted, flat('placements', a.placements));
        }
        unified.BiddingStrategy = { Search: search };
      }

      if (Object.keys(unified).length) item.UnifiedCampaign = unified;
      if (Object.keys(item).length === 1) throw new YandexApiError('Nothing to change: give at least one field.');
      const apply = () => update('campaigns', 'Campaigns', item);
      const warnings = await (a.weekly_budget === undefined
        ? apply()
        : accountBudget.guarded({ campaignId: a.campaign_id, amount: a.weekly_budget }, apply));
      const after = campaignView(await getCampaign(a.campaign_id));
      return { campaignId: a.campaign_id, ...compare(before, after, wanted), warnings };
    },
  );

  const getGroup = (id) => getOne('adgroups', 'AdGroups', 'Ad group', id, { FieldNames: ['Id', 'Name', 'CampaignId', 'RegionIds', 'NegativeKeywords'] });

  async function getAutotargeting(groupId) {
    const r = await direct.call(
      'keywords',
      'get',
      {
        SelectionCriteria: { AdGroupIds: [toId(groupId)] },
        FieldNames: ['Id', 'Keyword'],
        AutotargetingSettingsCategoriesFieldNames: Object.values(CATEGORIES),
        AutotargetingSettingsBrandOptionsFieldNames: Object.values(BRANDS),
      },
      V501,
    );
    return r?.Keywords?.find((k) => k.Keyword === '---autotargeting');
  }

  async function groupState(id) {
    const group = await getGroup(id);
    const auto = await getAutotargeting(id);
    const s = auto?.AutotargetingSettings;
    const view = {
      name: group.Name,
      region_ids: sorted(group.RegionIds ?? []),
      negative_keywords: group.NegativeKeywords?.Items ?? [],
      ...flat('autotargeting', read(CATEGORIES, s?.Categories)),
      ...flat('autotargeting_brands', read(BRANDS, s?.BrandOptions)),
    };
    return { group, auto, view };
  }

  tool(
    'direct_update_ad_group',
    'Edit an ad group in a Unified campaign: name, regions, negative keywords and autotargeting. Only the fields given change. ' +
      'Returns each changed field before and after. A group in a running campaign is refused unless launching is allowed and the user confirms.',
    {
      ad_group_id: idSchema,
      name: z.string().min(1).max(255).optional(),
      region_ids: z.array(z.number().int()).min(1).optional().describe('Replaces the regions'),
      ...negatives,
      autotargeting: switches(CATEGORIES).describe('Query categories Yandex may pick by itself; at least one must stay on'),
      autotargeting_brands: switches(BRANDS).describe('Which brand mentions autotargeting may match'),
      confirm,
    },
    async (a) => {
      const { group, auto, view: before } = await groupState(a.ad_group_id);
      guard(await getCampaign(group.CampaignId), a.confirm);
      const wanted = {};
      const item = { Id: toId(a.ad_group_id) };
      if (a.name !== undefined) item.Name = wanted.name = a.name;
      if (a.region_ids) {
        item.RegionIds = a.region_ids;
        wanted.region_ids = sorted(a.region_ids);
      }
      const negative = mergeNegatives(a, before.negative_keywords);
      if (negative) item.NegativeKeywords = items(negative);

      const categories = pick(CATEGORIES, a.autotargeting);
      const brands = pick(BRANDS, a.autotargeting_brands);
      const settings = {
        ...(Object.keys(categories).length ? { Categories: categories } : {}),
        ...(Object.keys(brands).length ? { BrandOptions: brands } : {}),
      };
      const editsAuto = Object.keys(settings).length > 0;
      if (editsAuto) {
        if (!auto) throw new YandexApiError(`Ad group ${a.ad_group_id} has no autotargeting to edit.`);
        for (const [label, now, next] of [
          ['autotargeting category', auto.AutotargetingSettings?.Categories, categories],
          ['autotargeting brand option', auto.AutotargetingSettings?.BrandOptions, brands],
        ]) {
          const final = Object.values({ ...now, ...next });
          if (final.length && !final.includes('YES')) throw new YandexApiError(`At least one ${label} must stay on.`);
        }
        Object.assign(wanted, flat('autotargeting', a.autotargeting), flat('autotargeting_brands', a.autotargeting_brands));
      }

      const editsGroup = Object.keys(item).length > 1;
      if (!editsGroup && !editsAuto) throw new YandexApiError('Nothing to change: give at least one field.');
      const warnings = editsGroup ? await update('adgroups', 'AdGroups', item) : [];
      if (editsAuto) {
        try {
          warnings.push(...(await update('keywords', 'Keywords', { Id: toId(auto.Id), AutotargetingSettings: settings })));
        } catch (e) {
          throw editsGroup ? new YandexApiError(`The ad group was updated, but its autotargeting was not: ${e.message}`) : e;
        }
      }
      const { view: after } = await groupState(a.ad_group_id);
      return { adGroupId: a.ad_group_id, ...compare(before, after, wanted), warnings };
    },
  );

  const getAd = (id) =>
    getOne('ads', 'Ads', 'Ad', id, {
      FieldNames: ['Id', 'CampaignId', 'Type', 'State', 'Status'],
      ResponsiveAdFieldNames: ['Titles', 'Texts', 'Href', 'AdImages', 'SitelinkSetId', 'DisplayUrlPath'],
    });

  const adView = ({ ResponsiveAd: r }) => ({
    titles: (r?.Titles ?? []).map((t) => t.Title),
    texts: (r?.Texts ?? []).map((t) => t.Text),
    image_hashes: (r?.AdImages?.Items ?? []).map((i) => i.ImageHash),
    href: r?.Href ?? null,
    display_url_path: r?.DisplayUrlPath ?? null,
    sitelink_set_id: r?.SitelinkSetId ?? null,
  });

  tool(
    'direct_update_ad',
    'Edit a combinatorial ad: titles, texts, images, link, display path and sitelinks. Only the fields given change; each list replaces the current one. ' +
      'Returns each changed field before and after. An ad in a running campaign is refused unless launching is allowed and the user confirms.',
    {
      ad_id: idSchema,
      titles: z.array(z.string().min(1).max(56)).min(1).max(7).optional(),
      texts: z.array(z.string().min(1).max(96)).min(1).max(3).optional().describe('81 characters each, plus up to 15 of . , ! : ; and quotes'),
      image_hashes: z.array(z.string().min(1)).max(5).optional().describe('AdImageHash values from direct_upload_image; [] removes all images'),
      href: z.string().url().optional(),
      display_url_path: z.string().max(20).optional(),
      sitelink_set_id: idSchema.optional(),
      confirm,
    },
    async (a) => {
      const current = await getAd(a.ad_id);
      if (current.Type !== 'RESPONSIVE_AD') throw new YandexApiError(`Ad ${a.ad_id} is ${current.Type}; only RESPONSIVE_AD can be edited.`);
      guard(await getCampaign(current.CampaignId), a.confirm);
      const before = adView(current);
      const { ad_id, confirm: _, ...fields } = a;
      const wanted = Object.fromEntries(given(fields));
      if (!Object.keys(wanted).length) throw new YandexApiError('Nothing to change: give at least one field.');
      // The API wants titles and texts in every update.
      const ad = { Titles: a.titles ?? before.titles, Texts: a.texts ?? before.texts };
      if (a.image_hashes) ad.AdImageHashes = items(a.image_hashes);
      if (a.href !== undefined) ad.Href = a.href;
      if (a.display_url_path !== undefined) ad.DisplayUrlPath = a.display_url_path || null;
      if (a.sitelink_set_id !== undefined) {
        ad.SitelinkSetId = toId(a.sitelink_set_id);
        wanted.sitelink_set_id = typeof ad.SitelinkSetId === 'bigint' ? String(ad.SitelinkSetId) : ad.SitelinkSetId;
      }
      if (a.display_url_path === '') wanted.display_url_path = null;
      const warnings = await update('ads', 'Ads', { Id: toId(ad_id), ResponsiveAd: ad });
      return { adId: ad_id, ...compare(before, adView(await getAd(ad_id)), wanted), warnings };
    },
  );
}
