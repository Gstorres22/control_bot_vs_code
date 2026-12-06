import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildClaudeHubArgs,
  buildCopilotRosterText,
  buildHubSystemPrompt,
} from '../src/services/hubIntegration';
import { HubMcpServer, type HubMcpServerDeps } from '../src/services/hubMcpServer';
import type { BotConfig } from '../src/shared/types';

const bots: BotConfig[] = [
  { id: 'b1', name: '@bot1', avatar: 'grok-orb', accentColor: '#fff', cliProvider: 'claude', flags: '', role: 'Arquiteto', scope: 'workspace' },
  { id: 'b2', name: '@bot2', avatar: 'neon-fox', accentColor: '#fff', cliProvider: 'copilot', flags: '', role: '', scope: 'workspace' },
];

function createServer(overrides: Partial<HubMcpServerDeps> = {}) {
  const sendToBot = vi.fn(async () => ({ ok: true, detail: 'Mensagem entregue a @bot2.' }));
  const server = new HubMcpServer({
    listBots: () => bots,
    getBot: (id) => bots.find((b) => b.id === id),
    getBotState: (id) => (id === 'b1' ? 'working' : 'stopped'),
    getProviderLabel: (b) => (b.cliProvider === 'claude' ? 'Claude Code' : 'GitHub Copilot'),
    sendToBot,
    version: '9.9.9',
    ...overrides,
  });
  return { server, sendToBot };
}

async function rpc(url: string, token: string | undefined, body: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

let active: HubMcpServer | undefined;
afterEach(() => {
  active?.dispose();
  active = undefined;
});

describe('HubMcpServer — MCP over Streamable HTTP (stateless JSON)', () => {
  it('listens on loopback only and rejects missing/unknown tokens, foreign origins and GET', async () => {
    const { server } = createServer();
    active = server;
    const url = await server.start();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const token = server.getTokenForBot('b1');

    expect((await rpc(url, undefined, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect((await rpc(url, 'wrong', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect(
      (await rpc(url, token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status
    ).toBe(403);
    const get = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    expect(get.status).toBe(405);

    server.revokeBot('b1');
    expect((await rpc(url, token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });

  it('handles initialize, notifications, tools/list and unknown methods', async () => {
    const { server } = createServer();
    active = server;
    const url = await server.start();
    const token = server.getTokenForBot('b1');

    const init = await rpc(url, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } },
    });
    expect(init.status).toBe(200);
    expect(init.json.result.protocolVersion).toBe('2025-06-18');
    expect(init.json.result.capabilities.tools).toBeDefined();
    expect(init.json.result.serverInfo).toEqual({ name: 'multi-cli-bot-hub', version: '9.9.9' });

    const unknownVersion = await rpc(url, token, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    expect(unknownVersion.json.result.protocolVersion).toBe('2025-06-18');

    const notification = await rpc(url, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notification.status).toBe(202);

    const list = await rpc(url, token, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_bots', 'send_to_bot']);

    const unknown = await rpc(url, token, { jsonrpc: '2.0', id: 4, method: 'resources/list' });
    expect(unknown.json.error.code).toBe(-32601);

    const batch = await rpc(url, token, [
      { jsonrpc: '2.0', id: 5, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ]);
    expect(batch.json).toEqual([{ jsonrpc: '2.0', id: 5, result: {} }]);
  });

  it('list_bots marks the calling bot (identified by its token) and reports states', async () => {
    const { server } = createServer();
    active = server;
    const url = await server.start();

    const res = await rpc(url, server.getTokenForBot('b2'), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_bots', arguments: {} },
    });
    const payload = JSON.parse(res.json.result.content[0].text);
    expect(payload.you).toBe('@bot2');
    expect(payload.bots).toEqual([
      { handle: '@bot1', provider: 'Claude Code', role: 'Arquiteto', state: 'working' },
      { handle: '@bot2', provider: 'GitHub Copilot', state: 'stopped', you: true },
    ]);
  });

  it('send_to_bot forwards caller id, target and message; failures come back as isError', async () => {
    const { server, sendToBot } = createServer();
    active = server;
    const url = await server.start();
    const token = server.getTokenForBot('b1');

    const ok = await rpc(url, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'send_to_bot', arguments: { to: '@bot2', message: 'Revise o auth' } },
    });
    expect(sendToBot).toHaveBeenCalledWith('b1', '@bot2', 'Revise o auth');
    expect(ok.json.result).toEqual({ content: [{ type: 'text', text: 'Mensagem entregue a @bot2.' }] });

    sendToBot.mockResolvedValueOnce({ ok: false, detail: 'Bot destino "@bot9" não encontrado.' });
    const fail = await rpc(url, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'send_to_bot', arguments: { to: '@bot9', message: 'oi' } },
    });
    expect(fail.json.result.isError).toBe(true);
    expect(fail.json.result.content[0].text).toContain('não encontrado');

    const missing = await rpc(url, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'send_to_bot', arguments: { to: '@bot2' } },
    });
    expect(missing.json.result.isError).toBe(true);
    expect(sendToBot).toHaveBeenCalledTimes(2);
  });
});

describe('hubIntegration — Claude launch args and Copilot roster', () => {
  it('writes a per-bot MCP config with the server URL and token, and builds Claude CLI args', async () => {
    const { server } = createServer();
    active = server;
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bothub-test-'));
    try {
      const args = await buildClaudeHubArgs(bots[0], { server, storageDir });
      const configPath = args[args.indexOf('--mcp-config') + 1];
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      expect(config.mcpServers.bothub).toEqual({
        type: 'http',
        url: server.getUrl(),
        headers: { Authorization: `Bearer ${server.getTokenForBot('b1')}` },
      });
      expect(args).toEqual([
        '--mcp-config',
        configPath,
        '--allowedTools',
        'mcp__bothub__list_bots',
        'mcp__bothub__send_to_bot',
        '--append-system-prompt',
        buildHubSystemPrompt(bots[0]),
        '--name',
        '@bot1',
      ]);
    } finally {
      fs.rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('keeps the system prompt on one line without cmd.exe metacharacters', () => {
    const prompt = buildHubSystemPrompt({ name: '@bot1', role: 'Revisar "auth" & <testes>\n100%' });
    expect(prompt).not.toMatch(/["&|<>^%\n]/);
    expect(prompt).toContain('@bot1');
    expect(prompt).toContain('send_to_bot');
  });

  it('lists the other bots for Copilot', () => {
    const label = (b: BotConfig) => (b.cliProvider === 'claude' ? 'Claude Code' : 'GitHub Copilot');
    expect(buildCopilotRosterText(bots[1], bots, label)).toBe(
      'Outros bots do hub com quem você pode falar: @bot1 (Claude Code, papel: Arquiteto).'
    );
    expect(buildCopilotRosterText(bots[0], [bots[0]], label)).toContain('não há outros bots');
  });
});
