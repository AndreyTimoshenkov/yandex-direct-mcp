#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
const server = createServer(config);
await server.connect(new StdioServerTransport());
// Logs go to stderr so they never corrupt the MCP stdio stream. Tokens are never printed.
console.error(
  `yandex-direct-mcp running (${config.direct.sandbox ? 'SANDBOX' : 'production'}; ` +
    `direct token ${config.direct.token ? 'set' : 'MISSING'}; wordstat ${config.wordstat.apiKey || config.wordstat.iamToken ? 'set' : 'not set'}; ` +
    `launch ${config.direct.allowLaunch ? 'ALLOWED' : 'blocked'})`,
);
