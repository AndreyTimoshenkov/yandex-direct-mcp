// Reads settings from environment variables. Tokens are never logged or returned by tools.

function bool(v, dflt = false) {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

// A spending limit that cannot be read must stop the server, not quietly mean "no limit".
export function limit(name, v) {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number such as 5000, not "${v}".`);
  return n;
}

export function loadConfig(env = process.env) {
  return {
    direct: {
      token: env.YANDEX_DIRECT_TOKEN?.trim() || '',
      clientLogin: env.YANDEX_DIRECT_CLIENT_LOGIN?.trim() || '',
      baseUrl: 'https://api.direct.yandex.com',
      language: env.YANDEX_DIRECT_LANGUAGE?.trim() || 'en',
      // Safety: launching ads (sending to moderation / resuming campaigns) is off unless explicitly enabled.
      allowLaunch: bool(env.YANDEX_DIRECT_ALLOW_LAUNCH, false),
      // Optional cap on weekly budget per campaign, in account currency (e.g. rubles).
      maxWeeklyBudget: limit('YANDEX_DIRECT_MAX_WEEKLY_BUDGET', env.YANDEX_DIRECT_MAX_WEEKLY_BUDGET),
      // Optional cap on the weekly budgets of all campaigns together.
      maxAccountWeeklyBudget: limit('YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET', env.YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET),
    },
    wordstat: {
      apiKey: env.YANDEX_WORDSTAT_API_KEY?.trim() || '',
      iamToken: env.YANDEX_WORDSTAT_IAM_TOKEN?.trim() || '',
      folderId: env.YANDEX_CLOUD_FOLDER_ID?.trim() || '',
      baseUrl: 'https://searchapi.api.cloud.yandex.net/v2/wordstat',
    },
  };
}
