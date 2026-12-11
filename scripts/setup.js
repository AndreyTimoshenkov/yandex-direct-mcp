#!/usr/bin/env node
// Interactive setup: asks for your tokens in the terminal (hidden input) and adds this server
// to Claude Desktop's config. Tokens are written only to your local Claude config file.
import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { limit } from '../src/config.js';

const SERVER_NAME = 'yandex-direct';
const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(repoDir, 'bin', 'yandex-direct-mcp.js');

function claudeConfigPath() {
  if (process.env.CLAUDE_CONFIG_PATH) return process.env.CLAUDE_CONFIG_PATH;
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform() === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let muted = false;
const origWrite = rl._writeToOutput?.bind(rl);
if (origWrite) rl._writeToOutput = (s) => (muted ? origWrite(s.includes('\n') ? '\n' : '') : origWrite(s));
const lines = rl[Symbol.asyncIterator]();

async function ask(question, { hidden = false, current } = {}) {
  const hint = current ? (hidden ? ' [Enter = keep current]' : ` [${current}]`) : '';
  process.stdout.write(`${question}${hint}: `);
  muted = hidden && process.stdin.isTTY;
  const { value, done } = await lines.next();
  muted = false;
  const answer = done ? '' : String(value).trim();
  return answer || current || '';
}

// Asks again until the answer is blank or a positive number; "5 000" is read as 5000.
async function askLimit(question, name, current) {
  for (;;) {
    const answer = (await ask(question, { current })).replace(/\s/g, '');
    try {
      limit(name, answer);
      return answer;
    } catch (e) {
      console.log(e.message);
      if (!process.stdin.isTTY) process.exit(1);
    }
  }
}

const yes = (s, dflt) => (s === '' ? dflt : /^(y|yes|д|да)$/i.test(s));

async function checkDirect(env) {
  const base = 'https://api.direct.yandex.com';
  const headers = { Authorization: `Bearer ${env.YANDEX_DIRECT_TOKEN}`, 'Accept-Language': 'en', 'Content-Type': 'application/json' };
  if (env.YANDEX_DIRECT_CLIENT_LOGIN) headers['Client-Login'] = env.YANDEX_DIRECT_CLIENT_LOGIN;
  try {
    const res = await fetch(`${base}/json/v5/clients`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ method: 'get', params: { FieldNames: ['Login', 'Currency'] } }),
    });
    const data = await res.json();
    if (data.error) return `✗ Yandex Direct answered: ${data.error.error_code} ${data.error.error_string}. ${data.error.error_detail || ''}`;
    const c = data.result?.Clients?.[0];
    return `✓ Connected to Yandex Direct: account ${c?.Login}, currency ${c?.Currency}`;
  } catch (e) {
    return `? Could not reach Yandex Direct to check the token (${[e.cause?.code, e.cause?.message || e.message].filter(Boolean).join(" ")}). Check internet, VPN or proxy. The config is saved anyway.`;
  }
}

async function main() {
  console.log('\nYandex Direct MCP setup\n');
  const cfgPath = claudeConfigPath();
  let cfg = {};
  if (existsSync(cfgPath)) {
    const raw = await readFile(cfgPath, 'utf8');
    if (raw.trim()) {
      try {
        cfg = JSON.parse(raw);
      } catch (e) {
        console.error(`Your Claude config at\n  ${cfgPath}\nis not valid JSON (${e.message}).\nFix or empty it first; nothing was changed.`);
        process.exit(1);
      }
    }
  }
  const prev = cfg.mcpServers?.[SERVER_NAME]?.env || {};

  const env = {};
  env.YANDEX_DIRECT_TOKEN = await ask('Yandex Direct OAuth token (input hidden)', { hidden: true, current: prev.YANDEX_DIRECT_TOKEN });
  if (!env.YANDEX_DIRECT_TOKEN) {
    console.error('A Direct token is required. See README step 2.');
    process.exit(1);
  }
  const login = await ask('Client login of the ad account (Enter to skip; needed for agencies or if your login manages several accounts)', { current: prev.YANDEX_DIRECT_CLIENT_LOGIN });
  if (login) env.YANDEX_DIRECT_CLIENT_LOGIN = login;
  for (const [name, question] of [
    ['YANDEX_DIRECT_MAX_WEEKLY_BUDGET', 'Max weekly budget per campaign, in account currency (Enter to skip)'],
    ['YANDEX_DIRECT_MAX_ACCOUNT_WEEKLY_BUDGET', 'Max weekly budget for the whole account, all campaigns together (Enter to skip)'],
  ]) {
    const cap = await askLimit(question, name, prev[name]);
    if (cap) env[name] = cap;
  }
  if (prev.YANDEX_DIRECT_ALLOW_LAUNCH) env.YANDEX_DIRECT_ALLOW_LAUNCH = prev.YANDEX_DIRECT_ALLOW_LAUNCH;

  if (yes(await ask('Set up Wordstat too? (y/N)', { current: prev.YANDEX_WORDSTAT_API_KEY ? 'y' : '' }), false)) {
    env.YANDEX_WORDSTAT_API_KEY = await ask('Yandex Cloud API key (input hidden)', { hidden: true, current: prev.YANDEX_WORDSTAT_API_KEY });
    env.YANDEX_CLOUD_FOLDER_ID = await ask('Yandex Cloud folder ID (starts with b1g)', { current: prev.YANDEX_CLOUD_FOLDER_ID });
  }
  rl.close();

  cfg.mcpServers ||= {};
  cfg.mcpServers[SERVER_NAME] = { command: process.execPath, args: [entry], env };

  await mkdir(dirname(cfgPath), { recursive: true });
  if (existsSync(cfgPath)) await copyFile(cfgPath, `${cfgPath}.bak`);
  await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });

  console.log(`\nSaved to ${cfgPath}${existsSync(`${cfgPath}.bak`) ? ' (previous version kept as .bak)' : ''}`);
  console.log(`Node: ${process.execPath}`);
  console.log(await checkDirect(env));
  console.log('\nNext: quit Claude completely (Cmd+Q on Mac) and open it again, then ask "Check my Yandex Direct connection".\n');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
