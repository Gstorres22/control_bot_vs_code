import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { BotConfig, CliProviderId, CliProviderInfo } from '../shared/types';
import {
  HUB_MCP_CLAUDE_TOOL_IDS,
  HUB_MCP_SERVER_NAME,
  HUB_MCP_TOOL_LIST_BOTS,
  HUB_MCP_TOOL_SEND_TO_BOT,
  type HubMcpServer,
} from './hubMcpServer';

/** CLIs that receive the hub MCP server at spawn time. */
const MCP_CAPABLE_PROVIDERS: ReadonlySet<CliProviderId> = new Set<CliProviderId>(['claude']);

export function isHubMcpCapable(provider: CliProviderId): boolean {
  return MCP_CAPABLE_PROVIDERS.has(provider);
}

/**
 * System-prompt addition for MCP-capable CLIs. Kept on one line and free of cmd.exe
 * metacharacters (quotes, & | < > ^ %) because `.cmd` shims run through `cmd /c`.
 */
export function buildHubSystemPrompt(bot: Pick<BotConfig, 'name' | 'role'>): string {
  const role = bot.role.replace(/\s+/g, ' ').trim();
  const text = [
    `Voce e o bot ${bot.name} do Multi-CLI Bot Hub no VS Code${role ? `, com o papel: ${role}` : ''}.`,
    `Outros bots do hub sao listados pela ferramenta MCP ${HUB_MCP_TOOL_LIST_BOTS} do servidor ${HUB_MCP_SERVER_NAME}`,
    `e recebem mensagens pela ferramenta ${HUB_MCP_TOOL_SEND_TO_BOT} do mesmo servidor.`,
    'Para falar com bots do hub use somente essas ferramentas, nunca outros mecanismos de mensagens entre sessoes.',
    'Mensagens de outros bots chegam como [Handoff de @handle] seguidas do texto e de como responder.',
  ].join(' ');
  return text.replace(/["&|<>^%]/g, ' ');
}

/** Roster + rules appended to GitHub Copilot (vscode.lm) bots, which reply with `HANDOFF @x:` lines. */
export function buildCopilotRosterText(
  self: Pick<BotConfig, 'id'>,
  bots: readonly BotConfig[],
  providerLabel: (bot: BotConfig) => string
): string {
  const others = bots.filter((b) => b.id !== self.id);
  if (others.length === 0) {
    return 'No momento não há outros bots no hub.';
  }
  const list = others
    .map((b) => `${b.name} (${providerLabel(b)}${b.role ? `, papel: ${b.role.replace(/\s+/g, ' ').trim()}` : ''})`)
    .join('; ');
  return `Outros bots do hub com quem você pode falar: ${list}.`;
}

export interface ClaudeHubArgsOptions {
  server: HubMcpServer;
  /** Private per-user directory (extension global storage) for the per-bot MCP config files */
  storageDir: string;
}

/**
 * Starts the hub MCP server if needed, writes the bot's MCP config (URL + its own bearer token)
 * and returns the Claude Code CLI args that connect the session to the hub.
 */
export async function buildClaudeHubArgs(
  bot: BotConfig,
  options: ClaudeHubArgsOptions
): Promise<string[]> {
  const url = await options.server.start();
  const token = options.server.getTokenForBot(bot.id);
  const configDir = path.join(options.storageDir, 'mcp');
  await fs.mkdir(configDir, { recursive: true });
  const configPath = path.join(configDir, `${bot.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  const config = {
    mcpServers: {
      [HUB_MCP_SERVER_NAME]: {
        type: 'http',
        url,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  };
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });

  return [
    '--mcp-config',
    configPath,
    '--allowedTools',
    ...HUB_MCP_CLAUDE_TOOL_IDS,
    '--append-system-prompt',
    buildHubSystemPrompt(bot),
    '--name',
    bot.name,
  ];
}

export function getProviderLabel(
  bot: BotConfig,
  getProvider: (id: CliProviderId) => CliProviderInfo | undefined
): string {
  return getProvider(bot.cliProvider)?.displayName ?? bot.cliProvider;
}
