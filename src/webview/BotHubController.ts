import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  BotSessionSnapshot,
  ExtToWebviewMessage,
  HubStateSnapshot,
  HubViewMode,
  WebviewToExtMessage,
} from '../shared/types';
import type { BotStore } from '../services/botStore';
import type { CliDiscoveryService } from '../services/cliDiscovery';
import type { HandoffEngine } from '../services/handoffEngine';
import type { MemoryService } from '../services/memoryService';
import type { PtyManager } from '../services/ptyManager';

const MAX_REPLAY_CHARS_PER_BOT = 64 * 1024;

/**
 * Keeps a rolling raw PTY output buffer per bot so switching between the Primary Side Bar,
 * Secondary Side Bar, or pop-out Editor tab — or early startup output arriving before
 * xterm.js mounts — never loses visible terminal output.
 */
export class PtyReplayBuffer {
  private readonly buffers = new Map<string, string>();

  public append(botId: string, chunk: string): void {
    if (!chunk) {
      return;
    }
    const prev = this.buffers.get(botId) ?? '';
    const next = prev + chunk;
    if (next.length > MAX_REPLAY_CHARS_PER_BOT) {
      this.buffers.set(botId, next.slice(-MAX_REPLAY_CHARS_PER_BOT));
    } else {
      this.buffers.set(botId, next);
    }
  }

  public get(botId: string): string {
    return this.buffers.get(botId) ?? '';
  }

  public entries(): Array<[string, string]> {
    return [...this.buffers.entries()];
  }

  public clear(botId: string): void {
    this.buffers.delete(botId);
  }

  public clearAll(): void {
    this.buffers.clear();
  }
}

export interface BotHubServiceDeps {
  extensionUri: vscode.Uri;
  output: vscode.OutputChannel;
  cliDiscovery: CliDiscoveryService;
  botStore: BotStore;
  memoryService: MemoryService;
  ptyManager: PtyManager;
  handoffEngine: HandoffEngine;
  replayBuffer: PtyReplayBuffer;
  ensureInitialDiscovery: () => Promise<void>;
  getWorkspaceRoot: () => string | undefined;
  getWorkspaceName: () => string;
}

/**
 * Builds strict-CSP HTML serving the compiled Vite bundle from `dist/webview/`
 * for both Side Bar WebviewView and Editor WebviewPanel hosts.
 */
export function buildBotHubWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const distWebviewDir = path.join(extensionUri.fsPath, 'dist', 'webview');
  const indexHtmlPath = path.join(distWebviewDir, 'index.html');

  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} data: blob:`,
    `font-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    `connect-src ${webview.cspSource}`,
  ].join('; ');

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

  if (fs.existsSync(indexHtmlPath)) {
    let html = fs.readFileSync(indexHtmlPath, 'utf8');

    // Remove crossorigin attributes that can interfere with vscode-webview-resource module loading
    html = html.replace(/\s+crossorigin(?:=["'][^"']*["'])?/gi, '');

    // Rewrite relative src/href attributes to VS Code webview URIs
    html = html.replace(
      /(src|href)=["'](?!https?:\/\/|data:|vscode-webview-resource:|#)(\.?\/?[^"']+)["']/g,
      (_match, attr: string, assetRelPath: string) => {
        const cleanRel = assetRelPath.replace(/^\.?\//, '');
        const assetUri = webview.asWebviewUri(
          vscode.Uri.joinPath(extensionUri, 'dist', 'webview', ...cleanRel.split('/'))
        );
        return `${attr}="${assetUri.toString()}"`;
      }
    );

    // Attach CSP nonce to every <script ...> tag
    html = html.replace(/<script(?=\s|>)/g, `<script nonce="${nonce}"`);

    if (html.includes('<head>')) {
      html = html.replace('<head>', `<head>\n    ${cspMeta}`);
    } else {
      html = `${cspMeta}\n${html}`;
    }

    return html;
  }

  return `<!DOCTYPE html>
<html lang="pt-BR">
  <head>
    <meta charset="UTF-8" />
    ${cspMeta}
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Multi-CLI Bot Hub</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #090b10;
        color: #e2e8f0;
        padding: 16px;
        box-sizing: border-box;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      }
      .box {
        max-width: 480px;
        padding: 20px 24px;
        border-radius: 12px;
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(15, 23, 42, 0.85);
      }
      code {
        background: rgba(56, 189, 248, 0.14);
        color: #38bdf8;
        padding: 2px 6px;
        border-radius: 6px;
      }
    </style>
  </head>
  <body>
    <div class="box">
      <h2>Multi-CLI Bot Hub — Build do Webview ausente</h2>
      <p>Os artefatos compilados em <code>dist/webview/</code> não foram encontrados.</p>
      <p>Execute <code>npm.cmd install &amp;&amp; npm.cmd run build</code> (CMD) na raiz do projeto e reabra o painel.</p>
    </div>
  </body>
</html>`;
}

/**
 * Shared message router and live-event bridge used by `BotHubViewProvider`
 * (Right-Side Secondary Side Bar).
 */
export class BotHubWebviewBridge implements vscode.Disposable {
  private readonly webview: vscode.Webview;
  private readonly viewMode: HubViewMode;
  private readonly deps: BotHubServiceDeps;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly autoStartingIds = new Set<string>();
  private webviewReady = false;
  private disposed = false;

  constructor(
    webview: vscode.Webview,
    viewMode: HubViewMode,
    deps: BotHubServiceDeps
  ) {
    this.webview = webview;
    this.viewMode = viewMode;
    this.deps = deps;

    this.webview.html = buildBotHubWebviewHtml(this.webview, this.deps.extensionUri);

    this.disposables.push(
      this.webview.onDidReceiveMessage((message: WebviewToExtMessage) => {
        void this.handleMessage(message);
      }),
      this.deps.ptyManager.onPtyData(({ botId, data }) => {
        if (this.webviewReady) {
          this.postMessage({ type: 'pty:data', botId, data });
        }
      }),
      this.deps.ptyManager.onPtyExit(({ botId, exitCode, signal }) => {
        this.postMessage({ type: 'pty:exit', botId, exitCode, signal });
      }),
      this.deps.ptyManager.onSessionChange((session) => {
        this.postMessage({ type: 'bot:sessionUpdate', session });
      }),
      this.deps.botStore.onDidChange(() => {
        const sessions = this.deps.ptyManager.syncWithStore();
        this.postMessage({ type: 'bot:sessionsSync', sessions });
      }),
      this.deps.memoryService.onDidChange((memory) => {
        this.postMessage({ type: 'memory:update', memory });
      }),
      this.deps.handoffEngine.onHandoffEvent(({ event, turnLock }) => {
        this.postMessage({ type: 'handoff:event', event, turnLock });
      }),
      this.deps.handoffEngine.onTurnLockChange((turnLock) => {
        this.postMessage({ type: 'handoff:turnLockUpdate', turnLock });
      })
    );
  }

  public postMessage(message: ExtToWebviewMessage): void {
    if (this.disposed) {
      return;
    }
    void this.webview.postMessage(message);
  }

  public async pushFullState(replayPtyOutput = false): Promise<BotSessionSnapshot[]> {
    if (this.disposed) {
      return [];
    }
    await this.deps.ensureInitialDiscovery();
    const sessions = this.deps.ptyManager.syncWithStore();
    const memory = await this.deps.memoryService.readSnapshot();

    const state: HubStateSnapshot = {
      workspaceName: this.deps.getWorkspaceName(),
      workspaceRoot: this.deps.getWorkspaceRoot(),
      viewMode: this.viewMode,
      providers: this.deps.cliDiscovery.getCached(),
      sessions,
      handoffConfig: this.deps.handoffEngine.getConfig(),
      turnLock: this.deps.handoffEngine.getTurnLockState(),
      recentHandoffs: this.deps.handoffEngine.getRecentHandoffs(),
      memory,
    };

    this.postMessage({ type: 'hub:state', state });

    if (replayPtyOutput) {
      this.webviewReady = true;
      for (const session of sessions) {
        const buffered = this.deps.replayBuffer.get(session.config.id);
        if (buffered) {
          this.postMessage({
            type: 'pty:data',
            botId: session.config.id,
            data: buffered,
          });
        }
      }
    }

    return sessions;
  }

  private async autoStartBotIfEligible(botId: string): Promise<void> {
    if (
      this.disposed ||
      this.autoStartingIds.has(botId) ||
      this.deps.ptyManager.isRunning(botId)
    ) {
      return;
    }

    const bot = this.deps.botStore.getBot(botId);
    if (!bot || !this.deps.cliDiscovery.isProviderAvailable(bot.cliProvider)) {
      return;
    }

    this.autoStartingIds.add(botId);
    try {
      this.deps.output.appendLine(
        `[BotHub] Auto-iniciando bot ${bot.name} (${bot.cliProvider})...`
      );
      const started = await this.deps.ptyManager.startBot(botId);
      this.postMessage({ type: 'bot:sessionUpdate', session: started });
      if (started.state === 'error' && started.errorMessage) {
        this.deps.output.appendLine(
          `[BotHub] Erro ao auto-iniciar ${bot.name}: ${started.errorMessage}`
        );
        this.notify('error', started.errorMessage);
      }
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.deps.output.appendLine(`[BotHub] Falha ao auto-iniciar ${bot.name}: ${errorText}`);
      this.notify('error', errorText);
    } finally {
      this.autoStartingIds.delete(botId);
    }
  }

  private async handleMessage(message: WebviewToExtMessage): Promise<void> {
    if (!message || typeof message.type !== 'string') {
      return;
    }

    try {
      switch (message.type) {
        case 'hub:ready': {
          this.deps.output.appendLine(`[Webview:${this.viewMode}] hub:ready recebido.`);
          const sessions = await this.pushFullState(true);
          const hasRunning = sessions.some((s) => this.deps.ptyManager.isRunning(s.config.id));
          if (!hasRunning) {
            const firstAvailableStopped = sessions.find(
              (s) => s.state === 'stopped' && s.cliAvailable
            );
            if (firstAvailableStopped) {
              void this.autoStartBotIfEligible(firstAvailableStopped.config.id);
            }
          }
          break;
        }

        case 'cli:refresh': {
          const providers = await this.deps.cliDiscovery.discoverAll();
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'cli:discovered', providers });
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          const availableCount = providers.filter((p) => p.available).length;
          this.deps.output.appendLine(
            `[CliDiscovery] Re-escaneamento concluído: ${availableCount}/${providers.length} disponíveis.`
          );
          this.notify(
            'info',
            `Descoberta concluída: ${availableCount}/${providers.length} provedores disponíveis.`
          );
          break;
        }

        case 'bot:create': {
          await this.deps.ensureInitialDiscovery();
          const created = await this.deps.botStore.createBot(message.bot);
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          this.deps.output.appendLine(
            `[BotStore] Bot criado: ${created.name} (${created.cliProvider})`
          );
          if (this.deps.cliDiscovery.isProviderAvailable(created.cliProvider)) {
            this.notify('info', `Bot ${created.name} criado — iniciando sessão...`);
            await this.autoStartBotIfEligible(created.id);
          } else {
            this.notify('info', `Bot ${created.name} criado com sucesso.`);
          }
          break;
        }

        case 'bot:update': {
          await this.deps.ensureInitialDiscovery();
          const updated = await this.deps.botStore.updateBot(message.bot);
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          this.notify('info', `Bot ${updated.name} atualizado.`);
          break;
        }

        case 'bot:delete': {
          await this.deps.ptyManager.stopBot(message.botId);
          this.deps.replayBuffer.clear(message.botId);
          await this.deps.botStore.deleteBot(message.botId);
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          break;
        }

        case 'bot:start': {
          await this.deps.ensureInitialDiscovery();
          this.deps.output.appendLine(
            `[PtyManager] Iniciando bot ${message.botId} (${message.cols ?? 'default'}x${message.rows ?? 'default'})`
          );
          const session = await this.deps.ptyManager.startBot(
            message.botId,
            message.cols,
            message.rows
          );
          this.postMessage({ type: 'bot:sessionUpdate', session });
          if (session.state === 'error' && session.errorMessage) {
            this.deps.output.appendLine(
              `[PtyManager] Erro ao iniciar ${session.config.name}: ${session.errorMessage}`
            );
            this.notify('error', session.errorMessage);
          }
          break;
        }

        case 'bot:stop': {
          this.deps.output.appendLine(`[PtyManager] Parando bot ${message.botId}`);
          const session = await this.deps.ptyManager.stopBot(message.botId);
          if (session) {
            this.postMessage({ type: 'bot:sessionUpdate', session });
          }
          break;
        }

        case 'bot:restart': {
          await this.deps.ensureInitialDiscovery();
          this.deps.replayBuffer.clear(message.botId);
          this.postMessage({ type: 'pty:clear', botId: message.botId });
          this.deps.output.appendLine(`[PtyManager] Reiniciando bot ${message.botId}`);
          const session = await this.deps.ptyManager.restartBot(
            message.botId,
            message.cols,
            message.rows
          );
          this.postMessage({ type: 'bot:sessionUpdate', session });
          if (session.state === 'error' && session.errorMessage) {
            this.deps.output.appendLine(
              `[PtyManager] Erro ao reiniciar ${session.config.name}: ${session.errorMessage}`
            );
            this.notify('error', session.errorMessage);
          }
          break;
        }

        case 'bot:bootstrap': {
          const sent = this.deps.ptyManager.injectBootstrap(message.botId);
          if (!sent) {
            this.notify('warning', 'Inicie a sessão do bot antes de re-injetar o bootstrap.');
          } else {
            this.notify('info', 'Diretiva de bootstrap (.memoria/ + Role) enviada ao terminal.');
          }
          break;
        }

        case 'bot:sendPrompt': {
          await this.deps.ensureInitialDiscovery();
          const trimmed = message.prompt.trim();
          if (!trimmed) {
            return;
          }
          this.deps.output.appendLine(
            `[BotHub] bot:sendPrompt -> ${message.botId} (${trimmed.length} chars)`
          );
          // A human message starts a new turn: automated bot-to-bot chains count from zero again
          this.deps.handoffEngine.noteUserTurn();
          const result = await this.deps.ptyManager.sendPrompt(message.botId, trimmed);
          if (result.session) {
            this.postMessage({ type: 'bot:sessionUpdate', session: result.session });
          }
          if (!result.ok && result.error) {
            this.deps.output.appendLine(
              `[BotHub] Falha em bot:sendPrompt (${message.botId}): ${result.error}`
            );
            this.notify('error', result.error);
          } else if (result.queued && result.blockedBy) {
            const botName = result.session?.config.name ?? 'O bot';
            this.notify(
              'warning',
              `${botName} está aguardando uma resposta no terminal: "${result.blockedBy}". ` +
                'Responda no terminal (setas + Enter) e sua mensagem será enviada em seguida.'
            );
          }
          break;
        }

        case 'pty:input': {
          const ok = this.deps.ptyManager.write(message.botId, message.data);
          if (!ok && (message.data.includes('\r') || message.data.includes('\n'))) {
            this.notify(
              'warning',
              'Sessão parada. Clique em "Iniciar Sessão" ou envie uma mensagem pela barra de chat abaixo.'
            );
          }
          break;
        }

        case 'pty:resize': {
          this.deps.ptyManager.resize(message.botId, message.cols, message.rows);
          break;
        }

        case 'pty:quickAction': {
          if (!this.deps.ptyManager.isRunning(message.botId)) {
            this.notify('warning', 'Sessão parada. Inicie o bot para enviar Quick Actions.');
            return;
          }
          this.deps.ptyManager.write(message.botId, message.input);
          break;
        }

        case 'handoff:dispatch': {
          await this.deps.ensureInitialDiscovery();
          const result = await this.deps.handoffEngine.dispatchHandoff({
            fromBotId: message.fromBotId,
            toBotId: message.toBotId,
            toBotHandle: message.toBotHandle,
            action: message.action,
            source: 'user',
          });
          if (!result.ok && result.error) {
            this.deps.output.appendLine(`[HandoffEngine] Erro: ${result.error}`);
            this.notify('error', result.error);
          }
          break;
        }

        case 'handoff:approvePending': {
          await this.deps.ensureInitialDiscovery();
          const result = await this.deps.handoffEngine.approvePendingHandoff();
          if (!result.ok && result.error) {
            this.notify('warning', result.error);
          } else {
            this.notify('info', 'Handoff pendente aprovado e enviado ao bot destino.');
          }
          break;
        }

        case 'handoff:resetTurnLock': {
          const turnLock = this.deps.handoffEngine.resetTurnLock();
          this.postMessage({ type: 'handoff:turnLockUpdate', turnLock });
          this.notify('info', 'Trava de Turnos resetada.');
          break;
        }

        case 'handoff:updateConfig': {
          const updated = this.deps.handoffEngine.updateConfig(message.config);
          const cfg = vscode.workspace.getConfiguration('multiCliBotHub');
          const target = this.deps.getWorkspaceRoot()
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
          if (typeof message.config.maxChainedHandoffs === 'number') {
            await cfg.update('maxChainedHandoffs', updated.maxChainedHandoffs, target);
          }
          if (typeof message.config.autoDetectInPty === 'boolean') {
            await cfg.update('autoDetectHandoffs', updated.autoDetectInPty, target);
          }
          await this.pushFullState(false);
          break;
        }

        case 'memory:refresh': {
          const memory = await this.deps.memoryService.readSnapshot();
          this.postMessage({ type: 'memory:update', memory });
          break;
        }

        case 'memory:saveFile': {
          const memory = await this.deps.memoryService.updateFile(message.file, message.content);
          this.postMessage({ type: 'memory:update', memory });
          this.notify('info', `.memoria/${message.file} salvo com sucesso.`);
          break;
        }

        case 'memory:openInEditor': {
          let filePath = this.deps.memoryService.getFilePath(message.file);
          if (!filePath && this.deps.getWorkspaceRoot()) {
            await this.deps.memoryService.ensureInitialized(this.deps.getWorkspaceRoot());
            filePath = this.deps.memoryService.getFilePath(message.file);
          }
          if (!filePath) {
            this.notify('warning', 'Abra uma pasta de workspace para inspecionar .memoria/.');
            return;
          }
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
          await vscode.window.showTextDocument(doc, { preview: false });
          break;
        }

        default: {
          const _exhaustive: never = message;
          void _exhaustive;
          break;
        }
      }
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      this.deps.output.appendLine(`[Webview:${this.viewMode}] Erro em ${message.type}: ${errorText}`);
      this.notify('error', errorText);
    }
  }

  private notify(level: 'info' | 'warning' | 'error', message: string): void {
    this.postMessage({ type: 'ui:notification', level, message });
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    while (this.disposables.length > 0) {
      const item = this.disposables.pop();
      try {
        item?.dispose();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
