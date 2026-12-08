// Reads settings from environment variables. Tokens are never logged or returned by tools.

function bool(v, dflt = false) {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function num(v) {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function loadConfig(env = process.env) {
  const sandbox = bool(env.YANDEX_DIRECT_SANDBOX, false);
  return {
    direct: {
      token: env.YANDEX_DIRECT_TOKEN?.trim() || '',
      clientLogin: env.YANDEX_DIRECT_CLIENT_LOGIN?.trim() || '',
      sandbox,
      baseUrl: sandbox ? 'https://api-sandbox.direct.yandex.com' : 'https://api.direct.yandex.com',
      language: env.YANDEX_DIRECT_LANGUAGE?.trim() || 'en',
      // Safety: launching ads (sending to moderation / resuming campaigns) is off unless explicitly enabled.
      allowLaunch: bool(env.YANDEX_DIRECT_ALLOW_LAUNCH, false),
      // Optional cap on weekly budget per campaign, in account currency (e.g. rubles).
      maxWeeklyBudget: num(env.YANDEX_DIRECT_MAX_WEEKLY_BUDGET),
    },
    wordstat: {
      apiKey: env.YANDEX_WORDSTAT_API_KEY?.trim() || '',
      iamToken: env.YANDEX_WORDSTAT_IAM_TOKEN?.trim() || '',
      folderId: env.YANDEX_CLOUD_FOLDER_ID?.trim() || '',
      baseUrl: 'https://searchapi.api.cloud.yandex.net/v2/wordstat',
    },
  };
}
