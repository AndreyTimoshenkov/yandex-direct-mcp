// Account-wide weekly limit: the weekly budgets of all active, paused and draft campaigns must fit under it.
import { YandexApiError, fromMicros } from './direct.js';

/** A campaign's weekly budget in account currency, or null when it has none we can read. */
export function weeklyBudget(campaign) {
  const strategy = campaign.UnifiedCampaign?.BiddingStrategy;
  const limits = [strategy?.Search, strategy?.Network].flatMap((side) =>
    Object.values(side ?? {}).map((block) => block?.WeeklySpendLimit).filter((v) => v != null),
  );
  return limits.length ? limits.reduce((sum, v) => sum + fromMicros(v), 0) : null;
}

export function createAccountBudget(direct, cap) {
  let queue = Promise.resolve();

  /** Throws when the planned weekly total, with `change` applied, is over the limit. */
  async function check(change = {}) {
    if (cap == null) return;
    const { campaignId, amount } = change;
    if ('amount' in change && amount == null) {
      throw new YandexApiError('weekly_budget is required: an account-wide weekly limit is set (YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET).');
    }
    const r = await direct.call(
      'campaigns',
      'get',
      { SelectionCriteria: { States: ['ON', 'OFF', 'SUSPENDED'] }, FieldNames: ['Id', 'Name'], UnifiedCampaignFieldNames: ['BiddingStrategy'] },
      { version: 'v501' },
    );
    if (r?.LimitedBy) throw new YandexApiError('Too many campaigns to check the account-wide weekly limit.');
    const all = r?.Campaigns ?? [];
    const own = all.find((c) => campaignId != null && String(c.Id) === String(campaignId));
    const ownBudget = own ? weeklyBudget(own) : null;
    // Lowering a budget is always fine, even while the total is still over.
    if (ownBudget != null && amount <= ownBudget) return;
    const others = all.filter((c) => c !== own);
    const unreadable = others.filter((c) => weeklyBudget(c) == null);
    if (unreadable.length) {
      throw new YandexApiError(`The account-wide weekly limit cannot be checked: no weekly budget on ${unreadable.map((c) => `"${c.Name}" (${c.Id})`).join(', ')}.`);
    }
    const total = others.reduce((sum, c) => sum + weeklyBudget(c), 0) + (amount ?? 0);
    if (total > cap) {
      throw new YandexApiError(
        `Weekly budgets would total ${total}, above the account limit set in YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET (${cap}).`,
      );
    }
  }

  // One at a time, so parallel calls cannot each pass the check and overshoot together.
  function guarded(change, action) {
    const run = queue.then(async () => {
      await check(change);
      return action();
    });
    queue = run.catch(() => {});
    return run;
  }

  return { guarded };
}
