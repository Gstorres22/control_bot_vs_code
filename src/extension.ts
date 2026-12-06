import * as vscode from 'vscode';
import { BotStore } from './services/botStore';
import { CliDiscoveryService } from './services/cliDiscovery';
import { HandoffEngine } from './services/handoffEngine';
import {
  buildClaudeHubArgs,
  buildCopilotRosterText,
  getProviderLabel,
  isHubMcpCapable,
} from './services/hubIntegration';
import { HubMcpServer, type HubMcpSendResult } from './services/hubMcpServer';
import { MemoryService } from './services/memoryService';
import { loadNodePty } from './services/ptyLoader';
import { PtyManager } from './services/ptyManager';
import {
  DEFAULT_HANDOFF_CONFIG,
  type BotConfig,
  type ExtToWebviewMessage,
} from './shared/types';
import { PtyReplayBuffer, type BotHubServiceDeps } from './webview/BotHubController';
import { BotHubViewProvider } from './webview/BotHubViewProvider';

interface ExtensionRuntime {
  output: vscode.OutputChannel;
  cliDiscovery: CliDiscoveryService;
  memoryService: MemoryService;
  botStore: BotStore;
  ptyManager: PtyManager;
  handoffEngine: HandoffEngine;
  replayBuffer: PtyReplayBuffer;
  viewProvider: BotHubViewProvider;
}

let activeRuntime: ExtensionRuntime | undefined;

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function getWorkspaceName(): string {
  return vscode.workspace.workspaceFolders?.[0]?.name ?? 'Sem Workspace';
}

function readExtensionSettings(): {
  maxChainedHandoffs: number;
  autoInitializeMemoria: boolean;
  autoDetectHandoffs: boolean;
} {
  const cfg = vscode.workspace.getConfiguration('multiCliBotHub');
  return {
    maxChainedHandoffs: cfg.get<number>(
      'maxChainedHandoffs',
      DEFAULT_HANDOFF_CONFIG.maxChainedHandoffs
    ),
    autoInitializeMemoria: cfg.get<boolean>('autoInitializeMemoria', true),
    autoDetectHandoffs: cfg.get<boolean>(
      'autoDetectHandoffs',
      DEFAULT_HANDOFF_CONFIG.autoDetectInPty
    ),
  };
}

function isHubMcpEnabled(): boolean {
  return vscode.workspace.getConfiguration('multiCliBotHub').get<boolean>('mcp.enabled', true);
}

export interface MultiCliBotHubApi {
  readonly cliDiscovery: CliDiscoveryService;
  readonly memoryService: MemoryService;
  readonly botStore: BotStore;
  readonly ptyManager: PtyManager;
  readonly handoffEngine: HandoffEngine;
  readonly hubMcpServer: HubMcpServer;
  readonly viewProvider: BotHubViewProvider;
  readonly loadNodePty: typeof loadNodePty;
  readonly ensureInitialDiscovery: () => Promise<void>;
}

export async function activate(
  context: vscode.ExtensionContext
): Promise<MultiCliBotHubApi> {
  const output = vscode.window.createOutputChannel('Multi-CLI Bot Hub');
  output.appendLine('[Extension] Ativando Multi-CLI Bot Hub...');

  const settings = readExtensionSettings();
  const workspaceRoot = getWorkspaceRoot();

  const cliDiscovery = new CliDiscoveryService();
  const memoryService = new MemoryService(workspaceRoot);
  const botStore = new BotStore(context, cliDiscovery);
  const log = (line: string): void => output.appendLine(line);
  const providerLabel = (bot: BotConfig): string =>
    getProviderLabel(bot, (id) => cliDiscovery.getProvider(id));

  // Hub MCP server: lets MCP-capable CLIs (Claude Code) list bots and message each other
  // through the hub. Created lazily on the first bot spawn; bound to 127.0.0.1 only.
  let hubMcpServer: HubMcpServer;

  const ptyManager = new PtyManager({
    botStore,
    cliDiscovery,
    getWorkspaceRoot,
    memoryService,
    log,
    getHubLaunchArgs: async (bot) => {
      if (!isHubMcpEnabled() || !isHubMcpCapable(bot.cliProvider)) {
        return [];
      }
      const args = await buildClaudeHubArgs(bot, {
        server: hubMcpServer,
        storageDir: context.globalStorageUri.fsPath,
      });
      log(`[HubMCP] ${bot.name} conectado ao servidor MCP do hub (${hubMcpServer.getUrl()}).`);
      return args;
    },
    getHubRosterText: (bot) =>
      buildCopilotRosterText(bot, botStore.listBots(), providerLabel),
  });
  const handoffEngine = new HandoffEngine({
    botStore,
    ptyManager,
    memoryService,
    initialConfig: {
      maxChainedHandoffs: settings.maxChainedHandoffs,
      autoDetectInPty: settings.autoDetectHandoffs,
    },
    getReplyChannel: (bot) =>
      isHubMcpEnabled() && isHubMcpCapable(bot.cliProvider) ? 'mcp' : 'text',
    log,
  });

  hubMcpServer = new HubMcpServer({
    listBots: () => botStore.listBots(),
    getBot: (id) => botStore.getBot(id),
    getBotState: (id) => ptyManager.getSession(id)?.state,
    getProviderLabel: providerLabel,
    log,
    version: String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '0.0.0'),
    sendToBot: async (fromBotId, toHandle, message): Promise<HubMcpSendResult> => {
      const result = await handoffEngine.dispatchHandoff({
        fromBotId,
        toBotHandle: toHandle,
        action: message,
        source: 'mcp',
      });
      if (!result.ok) {
        const handles = botStore
          .listBots()
          .filter((b) => b.id !== fromBotId)
          .map((b) => b.name)
          .join(', ');
        return {
          ok: false,
          detail: `${result.error ?? 'Falha ao enviar a mensagem.'}${handles ? ` Bots disponíveis: ${handles}.` : ''}`,
        };
      }
      const target = result.event?.toBotName ?? toHandle;
      if (result.queued && result.blockedBy) {
        return {
          ok: true,
          detail: `Mensagem enviada a ${target}, que está aguardando uma confirmação no terminal ("${result.blockedBy}"). Ela será entregue depois que o usuário responder.`,
        };
      }
      if (result.queued) {
        return {
          ok: true,
          detail: `Mensagem enviada a ${target}, que ainda está iniciando; ele a recebe assim que estiver pronto. A resposta, se houver, chegará como nova mensagem no seu terminal.`,
        };
      }
      return {
        ok: true,
        detail: `Mensagem entregue a ${target}. A resposta, se houver, chegará como nova mensagem no seu terminal.`,
      };
    },
  });
  const replayBuffer = new PtyReplayBuffer();

  const broadcastToViews = (message: ExtToWebviewMessage): void => {
    activeRuntime?.viewProvider.postMessage(message);
  };

  const refreshAllViews = async (): Promise<void> => {
    await activeRuntime?.viewProvider.pushFullState(false);
  };

  // Initialize shared .memoria/ workspace storage automatically if enabled
  if (settings.autoInitializeMemoria && workspaceRoot) {
    void memoryService.ensureInitialized(workspaceRoot).catch((error) => {
      output.appendLine(
        `[MemoryService] Falha ao inicializar .memoria/: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  // Run initial provider discovery (native CLIs via CMD/PATH + GitHub Copilot via VS Code extension/LM)
  let initialDiscoveryPromise: Promise<void> | undefined = cliDiscovery
    .discoverAll()
    .then((providers) => {
      const summary = providers
        .filter((p) => p.available)
        .map((p) => `${p.id}[${p.transport ?? 'pty'}]`)
        .join(', ');
      output.appendLine(
        `[CliDiscovery] Provedores disponíveis (${providers.filter((p) => p.available).length}/${providers.length}): ${summary || 'nenhum'}`
      );
      const sessions = ptyManager.syncWithStore();
      broadcastToViews({ type: 'cli:discovered', providers });
      broadcastToViews({ type: 'bot:sessionsSync', sessions });
    })
    .catch((error) => {
      output.appendLine(
        `[CliDiscovery] Erro na descoberta inicial: ${error instanceof Error ? error.message : String(error)}`
      );
    });

  const ensureInitialDiscovery = async (): Promise<void> => {
    if (initialDiscoveryPromise) {
      await initialDiscoveryPromise;
      initialDiscoveryPromise = undefined;
    } else if (cliDiscovery.getCached().length === 0) {
      await cliDiscovery.discoverAll();
    }
  };

  const serviceDeps: BotHubServiceDeps = {
    extensionUri: context.extensionUri,
    output,
    cliDiscovery,
    botStore,
    memoryService,
    ptyManager,
    handoffEngine,
    replayBuffer,
    ensureInitialDiscovery,
    getWorkspaceRoot,
    getWorkspaceName,
  };

  const viewProvider = new BotHubViewProvider(serviceDeps);

  activeRuntime = {
    output,
    cliDiscovery,
    memoryService,
    botStore,
    ptyManager,
    handoffEngine,
    replayBuffer,
    viewProvider,
  };

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.text = '$(hubot) Bot Hub';
  statusBarItem.tooltip = 'Abrir Multi-CLI Bot Hub na Barra Lateral Direita';
  statusBarItem.command = 'multiCliBotHub.openHub';
  statusBarItem.show();

  context.subscriptions.push(
    output,
    statusBarItem,
    viewProvider,
    vscode.window.registerWebviewViewProvider(BotHubViewProvider.viewType, viewProvider, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    ptyManager.onPtyData(({ botId, data }) => {
      replayBuffer.append(botId, data);
    }),
    botStore.onDidChange(() => {
      ptyManager.syncWithStore();
    }),
    vscode.commands.registerCommand('multiCliBotHub.openHub', async () => {
      try {
        await vscode.commands.executeCommand(`${BotHubViewProvider.viewType}.focus`);
      } catch (error) {
        output.appendLine(
          `[Extension] Fallback ao focar ${BotHubViewProvider.viewType}: ${error instanceof Error ? error.message : String(error)}`
        );
        await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar');
      }
    }),
    vscode.commands.registerCommand('multiCliBotHub.refreshClis', async () => {
      const providers = await cliDiscovery.discoverAll();
      const sessions = ptyManager.syncWithStore();
      broadcastToViews({ type: 'cli:discovered', providers });
      broadcastToViews({ type: 'bot:sessionsSync', sessions });

      const availableNames = providers.filter((p) => p.available).map((p) => p.displayName);
      output.appendLine(
        `[CliDiscovery] Comando refreshClis: ${availableNames.join(', ') || 'nenhum disponível'}`
      );
      void vscode.window.showInformationMessage(
        availableNames.length > 0
          ? `Multi-CLI Bot Hub: ${availableNames.length} provedores prontos (${availableNames.join(', ')}).`
          : 'Multi-CLI Bot Hub: Nenhum CLI ou extensão GitHub Copilot detectado.'
      );
    }),
    vscode.commands.registerCommand('multiCliBotHub.resetHandoffLock', () => {
      const turnLock = handoffEngine.resetTurnLock();
      broadcastToViews({ type: 'handoff:turnLockUpdate', turnLock });
      void vscode.window.showInformationMessage('Multi-CLI Bot Hub: Trava de Turnos resetada.');
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('multiCliBotHub')) {
        return;
      }
      const next = readExtensionSettings();
      handoffEngine.updateConfig({
        maxChainedHandoffs: next.maxChainedHandoffs,
        autoDetectInPty: next.autoDetectHandoffs,
      });
      void refreshAllViews();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const nextRoot = getWorkspaceRoot();
      const nextSettings = readExtensionSettings();
      if (nextSettings.autoInitializeMemoria && nextRoot) {
        void memoryService.ensureInitialized(nextRoot).catch((error) => {
          output.appendLine(
            `[MemoryService] Erro ao reinicializar .memoria/: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      }
    }),
    vscode.extensions.onDidChange(() => {
      // Automatically re-detect GitHub Copilot extension availability if extensions change
      void cliDiscovery.discoverAll().then((providers) => {
        const sessions = ptyManager.syncWithStore();
        broadcastToViews({ type: 'cli:discovered', providers });
        broadcastToViews({ type: 'bot:sessionsSync', sessions });
      });
    }),
    new vscode.Disposable(() => {
      void cleanupRuntime();
    }),
    new vscode.Disposable(() => hubMcpServer.dispose())
  );

  return {
    cliDiscovery,
    memoryService,
    botStore,
    ptyManager,
    handoffEngine,
    hubMcpServer,
    viewProvider,
    loadNodePty,
    ensureInitialDiscovery,
  };
}

function safeDispose(disposable: { dispose(): void }): void {
  try {
    disposable.dispose();
  } catch {
    // Ignore disposal errors during shutdown
  }
}

async function cleanupRuntime(): Promise<void> {
  const runtime = activeRuntime;
  if (!runtime) {
    return;
  }
  activeRuntime = undefined;

  safeDispose(runtime.viewProvider);

  try {
    await runtime.ptyManager.disposeAll();
  } catch {
    // Best-effort process cleanup
  }

  runtime.replayBuffer.clearAll();
  safeDispose(runtime.handoffEngine);
  safeDispose(runtime.memoryService);
  safeDispose(runtime.botStore);
  safeDispose(runtime.ptyManager);
  safeDispose(runtime.output);
}

export async function deactivate(): Promise<void> {
  await cleanupRuntime();
}
