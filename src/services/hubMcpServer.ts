import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BotConfig, BotRuntimeState } from '../shared/types';

/**
 * Local MCP server (Model Context Protocol, "Streamable HTTP" transport in stateless JSON mode)
 * hosted by the extension so bots running real CLIs (Claude Code, ...) can discover each other
 * and exchange messages through the hub — with Turn Lock, `.memoria/handoffs.log` auditing and
 * logging — instead of the hub scraping `@bot` directives out of terminal output.
 *
 * Security: listens on 127.0.0.1 only, every bot gets its own random bearer token (which also
 * identifies the calling bot), browser-originated requests are rejected (DNS-rebinding guard).
 */

export const HUB_MCP_SERVER_NAME = 'bothub';
export const HUB_MCP_TOOL_LIST_BOTS = 'list_bots';
export const HUB_MCP_TOOL_SEND_TO_BOT = 'send_to_bot';
/** Tool names as Claude Code exposes them (`mcp__<server>__<tool>`), used for `--allowedTools`. */
export const HUB_MCP_CLAUDE_TOOL_IDS = [
  `mcp__${HUB_MCP_SERVER_NAME}__${HUB_MCP_TOOL_LIST_BOTS}`,
  `mcp__${HUB_MCP_SERVER_NAME}__${HUB_MCP_TOOL_SEND_TO_BOT}`,
] as const;

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_HUB_MESSAGE_CHARS = 2000;

export interface HubMcpSendResult {
  ok: boolean;
  /** Human-readable outcome returned to the calling bot */
  detail: string;
}

export interface HubMcpServerDeps {
  listBots(): BotConfig[];
  getBot(botId: string): BotConfig | undefined;
  getBotState(botId: string): BotRuntimeState | undefined;
  getProviderLabel(bot: BotConfig): string;
  sendToBot(fromBotId: string, toHandle: string, message: string): Promise<HubMcpSendResult>;
  log?: (line: string) => void;
  version?: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const TOOL_DEFINITIONS = [
  {
    name: HUB_MCP_TOOL_LIST_BOTS,
    title: 'Listar bots do hub',
    description:
      'Lista os bots do Multi-CLI Bot Hub (handle, provedor, papel e estado), indicando qual deles é você. ' +
      'Use antes de enviar mensagens para descobrir os handles válidos.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: HUB_MCP_TOOL_SEND_TO_BOT,
    title: 'Enviar mensagem a outro bot',
    description:
      'Envia uma mensagem para outro bot do Multi-CLI Bot Hub (ex.: "@coder"). O hub entrega a mensagem no ' +
      'terminal do bot destino (iniciando-o se estiver parado), registra em .memoria/handoffs.log e aplica a ' +
      'Trava de Turnos. A ferramenta retorna assim que a mensagem é entregue; a resposta do outro bot, se houver, ' +
      'chega depois como uma nova mensagem no seu terminal.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Handle do bot destino, ex.: "@coder" (veja list_bots).' },
        message: {
          type: 'string',
          description: `Mensagem objetiva para o bot destino (máx. ${MAX_HUB_MESSAGE_CHARS} caracteres).`,
        },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
  },
] as const;

function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

export class HubMcpServer {
  private readonly deps: HubMcpServerDeps;
  private server: http.Server | undefined;
  private startPromise: Promise<string> | undefined;
  private url: string | undefined;
  private readonly tokenByBotId = new Map<string, string>();
  private readonly botIdByToken = new Map<string, string>();

  constructor(deps: HubMcpServerDeps) {
    this.deps = deps;
  }

  /** Starts the server on a random loopback port (idempotent). Resolves to the MCP endpoint URL. */
  public start(): Promise<string> {
    if (!this.startPromise) {
      this.startPromise = new Promise<string>((resolve, reject) => {
        const server = http.createServer((req, res) => {
          void this.handleHttp(req, res).catch((error) => {
            this.deps.log?.(`[HubMCP] Erro inesperado: ${error instanceof Error ? error.message : String(error)}`);
            if (!res.headersSent) {
              res.writeHead(500).end();
            }
          });
        });
        server.on('error', (error) => {
          this.startPromise = undefined;
          reject(error);
        });
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address() as AddressInfo;
          this.server = server;
          this.url = `http://127.0.0.1:${port}/mcp`;
          this.deps.log?.(`[HubMCP] Servidor MCP do hub ouvindo em ${this.url}`);
          resolve(this.url);
        });
      });
    }
    return this.startPromise;
  }

  public getUrl(): string | undefined {
    return this.url;
  }

  /** Bearer token identifying `botId` (created on first use, stable for this server's lifetime). */
  public getTokenForBot(botId: string): string {
    let token = this.tokenByBotId.get(botId);
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      this.tokenByBotId.set(botId, token);
      this.botIdByToken.set(token, botId);
    }
    return token;
  }

  public revokeBot(botId: string): void {
    const token = this.tokenByBotId.get(botId);
    if (token) {
      this.tokenByBotId.delete(botId);
      this.botIdByToken.delete(token);
    }
  }

  public dispose(): void {
    this.server?.close();
    this.server = undefined;
    this.startPromise = undefined;
    this.url = undefined;
    this.tokenByBotId.clear();
    this.botIdByToken.clear();
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }

    const origin = req.headers.origin;
    if (origin && !isLoopbackOrigin(origin)) {
      this.deps.log?.(`[HubMCP] Requisição recusada (Origin não-local: ${origin}).`);
      res.writeHead(403).end();
      return;
    }

    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    const callerBotId = token ? this.botIdByToken.get(token) : undefined;
    if (!callerBotId) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }

    if (req.method !== 'POST') {
      // Stateless server: no server-initiated SSE stream and no sessions to delete
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    let body: string;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(413).end();
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      this.writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const messages = Array.isArray(payload) ? payload : [payload];
    const responses: JsonRpcResponse[] = [];
    for (const message of messages) {
      const response = await this.handleRpc(message as JsonRpcRequest, callerBotId);
      if (response) {
        responses.push(response);
      }
    }

    if (responses.length === 0) {
      // Only notifications / responses were received
      res.writeHead(202).end();
      return;
    }
    this.writeJson(res, 200, Array.isArray(payload) ? responses : responses[0]);
  }

  private async handleRpc(
    message: JsonRpcRequest,
    callerBotId: string
  ): Promise<JsonRpcResponse | undefined> {
    const isNotification = message === null || typeof message !== 'object' || !('id' in message);
    const id = isNotification ? null : (message.id ?? null);
    const method = message && typeof message.method === 'string' ? message.method : undefined;

    if (!method) {
      return isNotification ? undefined : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (isNotification) {
      return undefined; // e.g. notifications/initialized
    }

    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>;

    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const caller = this.deps.getBot(callerBotId);
        this.deps.log?.(`[HubMCP] ${caller?.name ?? callerBotId} conectou (protocolo ${requested || '?'}).`);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'multi-cli-bot-hub', version: this.deps.version ?? '0.0.0' },
            instructions:
              `Você é ${caller?.name ?? 'um bot'} no Multi-CLI Bot Hub. Para falar com outros bots do hub use ` +
              `${HUB_MCP_TOOL_LIST_BOTS} e ${HUB_MCP_TOOL_SEND_TO_BOT}.`,
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
      case 'tools/call':
        return { jsonrpc: '2.0', id, result: await this.callTool(params, callerBotId) };
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }

  private async callTool(
    params: Record<string, unknown>,
    callerBotId: string
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const name = typeof params.name === 'string' ? params.name : '';
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    const caller = this.deps.getBot(callerBotId);
    const callerName = caller?.name ?? callerBotId;
    const text = (value: string, isError = false) => ({
      content: [{ type: 'text' as const, text: value }],
      ...(isError ? { isError: true } : {}),
    });

    if (name === HUB_MCP_TOOL_LIST_BOTS) {
      const bots = this.deps.listBots().map((bot) => ({
        handle: bot.name,
        provider: this.deps.getProviderLabel(bot),
        role: bot.role || undefined,
        state: this.deps.getBotState(bot.id) ?? 'stopped',
        you: bot.id === callerBotId || undefined,
      }));
      this.deps.log?.(`[HubMCP] ${callerName} chamou ${HUB_MCP_TOOL_LIST_BOTS} (${bots.length} bots).`);
      return text(JSON.stringify({ you: callerName, bots }, null, 2));
    }

    if (name === HUB_MCP_TOOL_SEND_TO_BOT) {
      const to = typeof args.to === 'string' ? args.to.trim() : '';
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      if (!to || !message) {
        return text('Informe "to" (handle do bot, ex.: "@coder") e "message".', true);
      }
      this.deps.log?.(`[HubMCP] ${callerName} -> ${to}: send_to_bot (${message.length} chars).`);
      const result = await this.deps.sendToBot(callerBotId, to, message);
      if (!result.ok) {
        this.deps.log?.(`[HubMCP] send_to_bot ${callerName} -> ${to} falhou: ${result.detail}`);
      }
      return text(result.detail, !result.ok);
    }

    return text(`Ferramenta desconhecida: ${name || '(vazia)'}.`, true);
  }

  private writeJson(res: http.ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(json),
    });
    res.end(json);
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
