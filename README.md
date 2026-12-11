# yandex-direct-mcp

An MCP server that lets Claude (or any MCP client) work with **Yandex Direct** and **Yandex Wordstat**:

- research keywords in Wordstat and build a keyword list for a campaign
- create campaigns, ad groups and keywords
- upload images and create text ads with images and sitelinks
- list everything and pause campaigns

It is built so that **nothing starts spending money by accident**. Everything it creates stays a draft until you explicitly allow launching (see [Safety](#safety)).

Each person runs it on their own computer with **their own** Yandex tokens. Tokens live only in your local MCP config, never in the repo and never in chat.

---

## 1. Install

You need [Node.js](https://nodejs.org) 18 or newer and git.

```bash
git clone https://github.com/AndreyTimoshenkov/yandex-direct-mcp.git
cd yandex-direct-mcp
npm install
npm test        # optional: runs offline tests, no tokens needed
```

Note the full path of the folder (run `pwd`). You'll need it below.

## 2. Get a Yandex Direct token

You do this once, in your browser, signed in to the Yandex account that owns (or manages) the ad account.

1. **Register an app.** Open [oauth.yandex.ru/client/new](https://oauth.yandex.ru/client/new), choose **For API access or debugging**, give it any name (e.g. "My Direct MCP"), and under **Data access** add **Using the Yandex Direct API (direct:api)**. Create it and copy the **ClientID**.
2. **Request API access.** In the Yandex Direct web interface open **Tools → API** and submit an access request for that ClientID ([how-to](https://yandex.ru/dev/direct/doc/ru/access-request)). Choose **full** access. Yandex reviews it, usually within hours to a couple of days. If it's rejected as a duplicate of another app's description, give the app a distinctive name and resubmit with a short note.
3. **Get the token.** Open
   `https://oauth.yandex.ru/authorize?response_type=token&client_id=YOUR_CLIENT_ID`
   click **Allow**, and copy the token from the page.
4. Put the token in your MCP config as `YANDEX_DIRECT_TOKEN` (step 4 below). Do not paste it into chats, docs, or the repo.

Agency accounts: also set `YANDEX_DIRECT_CLIENT_LOGIN` to the client's login.

Testing: the server works directly with your live account. That's safe: everything it creates is a draft, and nothing is sent to moderation or spends money unless you allow it.

## 3. Get Wordstat access (optional, for keyword research)

Wordstat is served through Yandex Cloud (Search API) and is billed by Yandex Cloud.

1. In the [Yandex Cloud console](https://console.yandex.cloud) pick or create a **folder** and copy its **folder ID** (starts with `b1g`).
2. Create a **service account** in that folder and give it the role **`search-api.webSearch.user`**.
3. Create an **API key** for that service account and copy it.
4. Put them in your MCP config as `YANDEX_WORDSTAT_API_KEY` and `YANDEX_CLOUD_FOLDER_ID`.

If you get `PERMISSION_DENIED`, the role is missing or the folder ID has a typo or extra space.

## 4. Connect it to Claude

**Easiest (Claude Desktop):** in the project folder run

```bash
npm run setup
```

It asks for your token in the terminal (typing is hidden), optionally sets up Wordstat, writes everything into Claude Desktop's config with the correct Node path, keeps a `.bak` of your old config, and checks the token. Then quit Claude completely (Cmd+Q) and reopen it. Run it again any time to change settings.

**By hand (Claude Desktop)**: Settings → Developer → Edit Config, and add (see `examples/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "yandex-direct": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/yandex-direct-mcp/bin/yandex-direct-mcp.js"],
      "env": {
        "YANDEX_DIRECT_TOKEN": "your-own-token",
        "YANDEX_DIRECT_MAX_WEEKLY_BUDGET": "5000",
        "YANDEX_WORDSTAT_API_KEY": "your-own-api-key",
        "YANDEX_CLOUD_FOLDER_ID": "b1g..."
      }
    }
  }
}
```

Use the full path from `which node` as `command` if you use nvm, edit the file in a code editor (TextEdit breaks the quotes), restart Claude Desktop and ask: *"Check my Yandex Direct connection."*

**Claude Code**:

```bash
claude mcp add yandex-direct \
  -e YANDEX_DIRECT_TOKEN=your-own-token \
  -e YANDEX_WORDSTAT_API_KEY=your-own-api-key \
  -e YANDEX_CLOUD_FOLDER_ID=b1g... \
  -- node /ABSOLUTE/PATH/TO/yandex-direct-mcp/bin/yandex-direct-mcp.js
```

## Settings

| Variable | Required | What it does |
|---|---|---|
| `YANDEX_DIRECT_TOKEN` | for Direct tools | Your OAuth token |
| `YANDEX_DIRECT_CLIENT_LOGIN` | agencies only | Client login to act on |
| `YANDEX_DIRECT_MAX_WEEKLY_BUDGET` | no, recommended | Refuse campaigns with a weekly budget above this (account currency) |
| `YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET` | no, recommended | Refuse anything that takes the weekly budgets of all active, paused and draft campaigns above this in total |
| `YANDEX_DIRECT_ALLOW_LAUNCH` | no | `true` = allow sending ads to moderation and resuming campaigns. Off by default |
| `YANDEX_DIRECT_LANGUAGE` | no | Language of API messages: `en` (default) or `ru` |
| `YANDEX_WORDSTAT_API_KEY` | for Wordstat | Yandex Cloud API key (or `YANDEX_WORDSTAT_IAM_TOKEN`) |
| `YANDEX_CLOUD_FOLDER_ID` | for Wordstat | Yandex Cloud folder ID |

## Safety

- New campaigns, ad groups, keywords and ads are **drafts**. Yandex does not show or charge for an ad until it is sent to moderation and approved.
- `direct_send_ads_to_moderation` and `direct_resume_campaigns` are **blocked** unless `YANDEX_DIRECT_ALLOW_LAUNCH=true`, and even then each call needs `confirm=true`, which Claude should only pass after you say yes.
- `YANDEX_DIRECT_MAX_WEEKLY_BUDGET` stops a campaign with a bigger budget from being created at all.
- Pausing (`direct_suspend_campaigns`) is always allowed.
- The `direct_update_*` tools change only the fields given and return each one before and after. Editing anything in a **running** campaign is blocked the same way as launching.
- The weekly budget cap also applies to edits.
- `YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET` caps all campaigns together when creating a campaign, raising a budget or launching. It limits planned budgets, not actual spending: changes made in Direct itself and unspent budget carried over by Yandex are not caught. For a hard stop, top up the account only by what you are ready to spend.
- Amounts are in your account currency (e.g. rubles); the server converts to Yandex micro-units.
- Tokens are read from the environment only, never returned by any tool, and never logged.

## Tools

**Wordstat**
- `wordstat_top_requests`: popular queries containing a phrase, plus related queries
- `wordstat_collect_keywords`: run several seed phrases, merge, de-duplicate, filter by volume and stop-words
- `wordstat_dynamics`: volume over time (seasonality)
- `wordstat_regions`: where a phrase is searched
- `wordstat_find_region`: region IDs by name

**Direct**
- `direct_check_connection`: account, currency, safety settings, API points left
- `direct_find_regions`: region IDs by name (213 Moscow, 225 Russia, 0 everywhere)
- `direct_list_campaigns`, `direct_create_campaign` (Unified Performance or classic Text campaign; WB_MAXIMUM_CLICKS, WB_MAXIMUM_CONVERSION_RATE, AVERAGE_CPC, AVERAGE_CPA)
- `direct_update_campaign`: name, weekly budget, negative keywords, Metrica counters, search placements (Maps and others), organization details and personalization, for Unified campaigns
- `direct_suspend_campaigns`, `direct_resume_campaigns` (guarded)
- `direct_list_ad_groups`, `direct_create_ad_group`
- `direct_update_ad_group`: name, regions, negative keywords and autotargeting categories
- `direct_add_keywords`, `direct_list_keywords`
- `direct_upload_image` (from a file on your computer, a URL, or base64), `direct_list_images`
- `direct_create_sitelinks`
- `direct_create_text_ad` (with optional image and sitelinks), `direct_list_ads`
- `direct_update_ad`: up to 7 titles, 3 texts and 5 images per combinatorial ad, plus link, display path and sitelinks
- `direct_send_ads_to_moderation` (guarded)
- `direct_api_get`: read-only access to any other Direct service

## Example prompt

> Use Wordstat to collect keywords in Russia for "учет рабочего времени", "тайм трекер", "трекер времени" with at least 50 searches a month, excluding "бесплатно" and "скачать". Then create a Unified campaign "Keepr – search" with a 5,000 ₽ weekly budget, one ad group for Russia with the best 30 keywords, upload `~/Keepr/landing.png`, and draft three text ads pointing to our landing page with UTM tags. Don't send anything to moderation.

## Sharing with colleagues

Send them the repo link. Each colleague follows steps 1–4 with **their own** Yandex login and their own tokens. If several people manage the same ad account, each still gets their own token (Yandex lets you add representatives to an account in Direct settings), so access can be revoked per person.

## Troubleshooting

- **spawn node ENOENT / server won't start**: Claude can't find Node. Use the full path from `which node` as `command` (or just run `npm run setup`).
- **Error 53 (authorization)**: token is wrong or expired; get a new one.
- **Error 58 (incomplete registration)**: Yandex hasn't approved full API access for your app yet. Check Direct → Tools → API → My requests.
- **Wrong account**: set `YANDEX_DIRECT_CLIENT_LOGIN`.

## Notes and limits

- Built against Direct API v5 (v501 for Unified Performance campaigns) and Yandex Cloud Search API v2 Wordstat. Yandex changes these APIs from time to time; if a call fails, the error from Yandex is returned as is.
- Each Direct call spends API points; `direct_check_connection` shows what's left.
- Ad IDs are longer than JavaScript numbers can hold, so they are returned as strings; pass them back exactly as shown.
- Yandex now saves new text ads as combinatorial (responsive) ads, and drops Title2 when both titles together are too long; add more titles, texts and images with `direct_update_ad`.
- Not yet covered: statistics reports, bid adjustments, callouts, video. `direct_api_get` can read most other objects.
