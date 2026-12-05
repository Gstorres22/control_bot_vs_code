import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {
  ExtToWebviewMessage,
  HubStateSnapshot,
  WebviewToExtMessage,
} from '../shared/types';
import type { BotStore } from '../services/botStore';
import type { CliDiscoveryService } from '../services/cliDiscovery';
import type { HandoffEngine } from '../services/handoffEngine';
import type { MemoryService } from '../services/memoryService';
import type { PtyManager } from '../services/ptyManager';

export interface BotHubPanelDeps {
  extensionUri: vscode.Uri;
  cliDiscovery: CliDiscoveryService;
  botStore: BotStore;
  memoryService: MemoryService;
  ptyManager: PtyManager;
  handoffEngine: HandoffEngine;
  ensureInitialDiscovery: () => Promise<void>;
  getWorkspaceRoot: () => string | undefined;
  getWorkspaceName: () => string;
  onPanelDisposed?: () => void;
}

export class BotHubPanel implements vscode.Disposable {
  public static readonly viewType = 'multiCliBotHub.panel';
  private static currentPanel: BotHubPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly deps: BotHubPanelDeps;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;

  public static createOrShow(deps: BotHubPanelDeps): BotHubPanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (BotHubPanel.currentPanel && !BotHubPanel.currentPanel.disposed) {
      BotHubPanel.currentPanel.panel.reveal(column);
      void BotHubPanel.currentPanel.pushFullState();
      return BotHubPanel.currentPanel;
    }

    const distWebviewUri = vscode.Uri.joinPath(deps.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel(
      BotHubPanel.viewType,
      'Multi-CLI Bot Hub',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [distWebviewUri],
      }
    );

    BotHubPanel.currentPanel = new BotHubPanel(panel, deps);
    return BotHubPanel.currentPanel;
  }

  public static getCurrent(): BotHubPanel | undefined {
    return BotHubPanel.currentPanel && !BotHubPanel.currentPanel.disposed
      ? BotHubPanel.currentPanel
      : undefined;
  }

  public static disposeCurrent(): void {
    if (BotHubPanel.currentPanel) {
      BotHubPanel.currentPanel.dispose();
    }
  }

  private constructor(panel: vscode.WebviewPanel, deps: BotHubPanelDeps) {
    this.panel = panel;
    this.deps = deps;

    this.panel.webview.html = this.buildWebviewHtml(this.panel.webview);

    this.disposables.push(
      this.panel.onDidDispose(() => {
        this.dispose();
      }),
      this.panel.webview.onDidReceiveMessage((message: WebviewToExtMessage) => {
        void this.handleMessage(message);
      }),
      this.deps.ptyManager.onPtyData(({ botId, data }) => {
        this.postMessage({ type: 'pty:data', botId, data });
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
    void this.panel.webview.postMessage(message);
  }

  public async pushFullState(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.deps.ensureInitialDiscovery();
    const sessions = this.deps.ptyManager.syncWithStore();
    const memory = await this.deps.memoryService.readSnapshot();

    const state: HubStateSnapshot = {
      workspaceName: this.deps.getWorkspaceName(),
      workspaceRoot: this.deps.getWorkspaceRoot(),
      providers: this.deps.cliDiscovery.getCached(),
      sessions,
      handoffConfig: this.deps.handoffEngine.getConfig(),
      turnLock: this.deps.handoffEngine.getTurnLockState(),
      recentHandoffs: this.deps.handoffEngine.getRecentHandoffs(),
      memory,
    };

    this.postMessage({ type: 'hub:state', state });
  }

  private async handleMessage(message: WebviewToExtMessage): Promise<void> {
    if (!message || typeof message.type !== 'string') {
      return;
    }

    try {
      switch (message.type) {
        case 'hub:ready': {
          await this.pushFullState();
          break;
        }

        case 'cli:refresh': {
          const providers = await this.deps.cliDiscovery.discoverAll();
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'cli:discovered', providers });
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          const availableCount = providers.filter((p) => p.available).length;
          this.notify('info', `Descoberta de CLIs concluída: ${availableCount}/${providers.length} disponíveis.`);
          break;
        }

        case 'bot:create': {
          const created = await this.deps.botStore.createBot(message.bot);
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          this.notify('info', `Bot ${created.name} criado com sucesso.`);
          break;
        }

        case 'bot:update': {
          const updated = await this.deps.botStore.updateBot(message.bot);
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          this.notify('info', `Bot ${updated.name} atualizado.`);
          break;
        }

        case 'bot:delete': {
          await this.deps.ptyManager.stopBot(message.botId);
          await this.deps.botStore.deleteBot(message.botId);
          const sessions = this.deps.ptyManager.syncWithStore();
          this.postMessage({ type: 'bot:sessionsSync', sessions });
          break;
        }

        case 'bot:start': {
          const session = await this.deps.ptyManager.startBot(
            message.botId,
            message.cols,
            message.rows
          );
          this.postMessage({ type: 'bot:sessionUpdate', session });
          break;
        }

        case 'bot:stop': {
          const session = await this.deps.ptyManager.stopBot(message.botId);
          if (session) {
            this.postMessage({ type: 'bot:sessionUpdate', session });
          }
          break;
        }

        case 'bot:restart': {
          this.postMessage({ type: 'pty:clear', botId: message.botId });
          const session = await this.deps.ptyManager.restartBot(
            message.botId,
            message.cols,
            message.rows
          );
          this.postMessage({ type: 'bot:sessionUpdate', session });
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

        case 'pty:input': {
          this.deps.ptyManager.write(message.botId, message.data);
          break;
        }

        case 'pty:resize': {
          this.deps.ptyManager.resize(message.botId, message.cols, message.rows);
          break;
        }

        case 'pty:quickAction': {
          if (!this.deps.ptyManager.isRunning(message.botId)) {
            this.notify('warning', 'Sessão PTY parada. Inicie o bot para enviar Quick Actions.');
            return;
          }
          this.deps.ptyManager.write(message.botId, message.input);
          break;
        }

        case 'handoff:dispatch': {
          const result = await this.deps.handoffEngine.dispatchHandoff({
            fromBotId: message.fromBotId,
            toBotId: message.toBotId,
            toBotHandle: message.toBotHandle,
            action: message.action,
            source: 'user',
          });
          if (!result.ok && result.error) {
            this.notify('error', result.error);
          }
          break;
        }

        case 'handoff:approvePending': {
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
          await this.pushFullState();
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
      this.notify('error', errorText);
    }
  }

  private notify(level: 'info' | 'warning' | 'error', message: string): void {
    this.postMessage({ type: 'ui:notification', level, message });
  }

  private buildWebviewHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const distWebviewDir = path.join(this.deps.extensionUri.fsPath, 'dist', 'webview');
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

      // Rewrite relative src/href attributes (e.g. "./assets/index.js" or "/assets/index.css") to webview URIs
      html = html.replace(
        /(src|href)=["'](?!https?:\/\/|data:|vscode-webview-resource:|#)(\.?\/?[^"']+)["']/g,
        (_match, attr: string, assetRelPath: string) => {
          const cleanRel = assetRelPath.replace(/^\.?\//, '');
          const assetUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.deps.extensionUri, 'dist', 'webview', ...cleanRel.split('/'))
          );
          return `${attr}="${assetUri.toString()}"`;
        }
      );

      // Attach nonce to every <script ...> tag
      html = html.replace(/<script(?=\s|>)/g, `<script nonce="${nonce}"`);

      // Inject CSP meta tag inside <head>
      if (html.includes('<head>')) {
        html = html.replace('<head>', `<head>\n    ${cspMeta}`);
      } else {
        html = `${cspMeta}\n${html}`;
      }

      return html;
    }

    // Fallback HTML if dist/webview has not been compiled yet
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
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      }
      .box {
        max-width: 520px;
        padding: 24px 28px;
        border-radius: 14px;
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
      <p>Execute <code>npm install && npm run build</code> na raiz do projeto e reabra o painel.</p>
    </div>
  </body>
</html>`;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    BotHubPanel.currentPanel = undefined;

    // Guaranteed zero orphan CLI child processes when closing the Hub panel
    void this.deps.ptyManager.disposeAll();

    while (this.disposables.length > 0) {
      const item = this.disposables.pop();
      try {
        item?.dispose();
      } catch {
        // Ignore disposal errors during teardown
      }
    }

    try {
      this.panel.dispose();
    } catch {
      // Panel may already be disposed by VS Code
    }

    this.deps.onPanelDisposed?.();
  }
}
