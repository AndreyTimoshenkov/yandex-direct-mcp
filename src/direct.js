// Minimal client for the Yandex Direct API (JSON, v5 / v501).
// Docs: https://yandex.com/dev/direct/doc/en/

export class YandexApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'YandexApiError';
    this.details = details;
  }
}

export const toMicros = (amount) => Math.round(Number(amount) * 1_000_000);
export const fromMicros = (micros) => (micros == null ? micros : Number(micros) / 1_000_000);

// Ad IDs exceed Number.MAX_SAFE_INTEGER, so JSON.parse would silently round them: such integers become strings.
export function parseJson(text) {
  return JSON.parse(
    text.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) =>
      /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? `"${token}"` : token,
    ),
  );
}

// The API expects IDs as JSON numbers, so a string ID too long for a Number travels as a BigInt.
export const toId = (id) => (Number.isSafeInteger(Number(id)) ? Number(id) : BigInt(id));

const BIG = '@@bigint:';
export function stringifyJson(value) {
  return JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? `${BIG}${v}` : v)).replace(new RegExp(`"${BIG}(\\d+)"`, 'g'), '$1');
}

export class DirectClient {
  constructor(cfg, fetchImpl = globalThis.fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.lastUnits = null;
  }

  ensureToken() {
    if (!this.cfg.token) {
      throw new YandexApiError(
        'YANDEX_DIRECT_TOKEN is not set. Add your OAuth token to the MCP server environment (see README, "Get a Yandex Direct token").',
      );
    }
  }

  /**
   * Call a Direct API service method.
   * @param {string} service e.g. "campaigns"
   * @param {string} method e.g. "add"
   * @param {object} params
   * @param {{version?: 'v5'|'v501'}} opts
   */
  async call(service, method, params = {}, { version = 'v5' } = {}) {
    this.ensureToken();
    const url = `${this.cfg.baseUrl}/json/${version}/${service}`;
    const headers = {
      Authorization: `Bearer ${this.cfg.token}`,
      'Accept-Language': this.cfg.language || 'en',
      'Content-Type': 'application/json; charset=utf-8',
    };
    if (this.cfg.clientLogin) headers['Client-Login'] = this.cfg.clientLogin;

    const res = await this.fetch(url, {
      method: 'POST',
      headers,
      body: stringifyJson({ method, params }),
    });
    const units = res.headers?.get?.('Units');
    if (units) this.lastUnits = units; // "spent/remaining/daily limit"
    const text = await res.text();
    let data;
    try {
      data = parseJson(text);
    } catch {
      throw new YandexApiError(`Yandex Direct returned non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }
    if (data.error) {
      const e = data.error;
      throw new YandexApiError(
        `Yandex Direct error ${e.error_code}: ${e.error_string}${e.error_detail ? ` (${e.error_detail})` : ''}`,
        { code: e.error_code, requestId: e.request_id },
      );
    }
    if (!res.ok) throw new YandexApiError(`Yandex Direct HTTP ${res.status}`);
    return data.result;
  }

  /**
   * For add/update/delete-style calls: returns {ok: [...ids], failed: [...]} and never hides per-item errors.
   */
  static splitResults(results = []) {
    const ok = [];
    const failed = [];
    results.forEach((r, i) => {
      if (r.Errors?.length) failed.push({ index: i, errors: r.Errors.map(fmtIssue) });
      else ok.push({ index: i, id: r.Id, warnings: r.Warnings?.map(fmtIssue) });
    });
    return { ok, failed };
  }
}

function fmtIssue(x) {
  return `${x.Code}: ${x.Message}${x.Details ? ` (${x.Details})` : ''}`;
}

// Build a bidding strategy block from simple inputs (amounts in account currency).
export function buildStrategy({ strategy, weeklyBudget, averageCpc, goalId, averageCpa, network = true, campaignType = 'UNIFIED' }) {
  const search = { BiddingStrategyType: strategy };
  switch (strategy) {
    case 'WB_MAXIMUM_CLICKS':
      search.WbMaximumClicks = { WeeklySpendLimit: toMicros(weeklyBudget) };
      break;
    case 'WB_MAXIMUM_CONVERSION_RATE':
      search.WbMaximumConversionRate = { WeeklySpendLimit: toMicros(weeklyBudget), GoalId: goalId };
      break;
    case 'AVERAGE_CPC':
      search.AverageCpc = { AverageCpc: toMicros(averageCpc), ...(weeklyBudget ? { WeeklySpendLimit: toMicros(weeklyBudget) } : {}) };
      break;
    case 'AVERAGE_CPA':
      search.AverageCpa = { AverageCpa: toMicros(averageCpa), GoalId: goalId, ...(weeklyBudget ? { WeeklySpendLimit: toMicros(weeklyBudget) } : {}) };
      break;
    default:
      throw new YandexApiError(`Unsupported strategy ${strategy}`);
  }
  const networkBlock = network
    ? campaignType === 'TEXT'
      ? { BiddingStrategyType: 'NETWORK_DEFAULT', NetworkDefault: {} }
      : { BiddingStrategyType: 'NETWORK_DEFAULT' }
    : { BiddingStrategyType: 'SERVING_OFF' };
  return { Search: search, Network: networkBlock };
}
