import * as vscode from 'vscode';
import { BotStore } from './services/botStore';
import { CliDiscoveryService } from './services/cliDiscovery';
import { HandoffEngine } from './services/handoffEngine';
import { MemoryService } from './services/memoryService';
import { PtyManager } from './services/ptyManager';
import { DEFAULT_HANDOFF_CONFIG } from './shared/types';
import { BotHubPanel, type BotHubPanelDeps } from './webview/BotHubPanel';

interface ExtensionRuntime {
  output: vscode.OutputChannel;
  cliDiscovery: CliDiscoveryService;
  memoryService: MemoryService;
  botStore: BotStore;
  ptyManager: PtyManager;
  handoffEngine: HandoffEngine;
  sidebarProvider: BotHubSidebarProvider;
}

let activeRuntime: ExtensionRuntime | undefined;

class SidebarItem extends vscode.TreeItem {
  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    options?: {
      description?: string;
      tooltip?: string;
      iconId?: string;
      command?: vscode.Command;
      section?: 'clis' | 'bots';
    }
  ) {
    super(label, collapsibleState);
    this.description = options?.description;
    this.tooltip = options?.tooltip;
    if (options?.iconId) {
      this.iconPath = new vscode.ThemeIcon(options.iconId);
    }
    if (options?.command) {
      this.command = options.command;
    }
    this.section = options?.section;
  }

  public readonly section?: 'clis' | 'bots';
}

class BotHubSidebarProvider implements vscode.TreeDataProvider<SidebarItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SidebarItem | undefined | void>();
  public readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly cliDiscovery: CliDiscoveryService,
    private readonly ptyManager: PtyManager
  ) {}

  public refresh(): void {
    this.emitter.fire();
  }

  public getTreeItem(element: SidebarItem): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: SidebarItem): SidebarItem[] {
    if (!element) {
      const providers = this.cliDiscovery.getCached();
      const available = providers.filter((p) => p.available).length;
      const sessions = this.ptyManager.getSessions();
      const running = sessions.filter(
        (s) => s.state !== 'stopped' && s.state !== 'error'
      ).length;

      return [
        new SidebarItem('Abrir Multi-CLI Bot Hub', vscode.TreeItemCollapsibleState.None, {
          description: 'Painel Grok Bot',
          iconId: 'hubot',
          command: {
            command: 'multiCliBotHub.openHub',
            title: 'Abrir Multi-CLI Bot Hub',
          },
        }),
        new SidebarItem('CLIs Detectados', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${available}/${providers.length || 5}`,
          iconId: 'terminal',
          section: 'clis',
        }),
        new SidebarItem('Bots Configurados', vscode.TreeItemCollapsibleState.Expanded, {
          description: `${running}/${sessions.length} ativos`,
          iconId: 'organization',
          section: 'bots',
        }),
      ];
    }

    if (element.section === 'clis') {
      const providers = this.cliDiscovery.getCached();
      if (providers.length === 0) {
        return [
          new SidebarItem('Escaneando PATH...', vscode.TreeItemCollapsibleState.None, {
            iconId: 'sync~spin',
          }),
        ];
      }
      return providers.map(
        (provider) =>
          new SidebarItem(provider.displayName, vscode.TreeItemCollapsibleState.None, {
            description: provider.available ? provider.version || 'Disponível' : 'Não instalado',
            tooltip: provider.resolvedPath ?? provider.binaryCandidates.join(', '),
            iconId: provider.available ? 'pass-filled' : 'circle-slash',
            command: {
              command: 'multiCliBotHub.openHub',
              title: 'Abrir Multi-CLI Bot Hub',
            },
          })
      );
    }

    if (element.section === 'bots') {
      const sessions = this.ptyManager.getSessions();
      if (sessions.length === 0) {
        return [
          new SidebarItem('Nenhum bot configurado', vscode.TreeItemCollapsibleState.None, {
            description: 'Clique para criar',
            iconId: 'add',
            command: {
              command: 'multiCliBotHub.openHub',
              title: 'Abrir Multi-CLI Bot Hub',
            },
          }),
        ];
      }
      return sessions.map(
        (session) =>
          new SidebarItem(session.config.name, vscode.TreeItemCollapsibleState.None, {
            description: `${session.config.cliProvider} · ${session.state}`,
            tooltip: session.config.role || session.config.flags,
            iconId:
              session.state === 'working'
                ? 'sync~spin'
                : session.state === 'waiting_input'
                  ? 'bell-dot'
                  : session.state === 'error'
                    ? 'error'
                    : session.state === 'stopped'
                      ? 'debug-stop'
                      : 'vm-running',
            command: {
              command: 'multiCliBotHub.openHub',
              title: 'Abrir Multi-CLI Bot Hub',
            },
          })
      );
    }

    return [];
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}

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

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('Multi-CLI Bot Hub');
  const settings = readExtensionSettings();
  const workspaceRoot = getWorkspaceRoot();

  const cliDiscovery = new CliDiscoveryService();
  const memoryService = new MemoryService(workspaceRoot);
  const botStore = new BotStore(context, cliDiscovery);
  const ptyManager = new PtyManager({
    botStore,
    cliDiscovery,
    getWorkspaceRoot,
  });
  const handoffEngine = new HandoffEngine({
    botStore,
    ptyManager,
    memoryService,
    initialConfig: {
      maxChainedHandoffs: settings.maxChainedHandoffs,
      autoDetectInPty: settings.autoDetectHandoffs,
    },
  });
  const sidebarProvider = new BotHubSidebarProvider(cliDiscovery, ptyManager);

  activeRuntime = {
    output,
    cliDiscovery,
    memoryService,
    botStore,
    ptyManager,
    handoffEngine,
    sidebarProvider,
  };

  // Initialize shared .memoria/ workspace storage automatically if enabled
  if (settings.autoInitializeMemoria && workspaceRoot) {
    void memoryService.ensureInitialized(workspaceRoot).catch((error) => {
      output.appendLine(
        `[MemoryService] Falha ao inicializar .memoria/: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  // Run initial CLI auto-discovery asynchronously without blocking activation
  let initialDiscoveryPromise: Promise<void> | undefined = cliDiscovery
    .discoverAll()
    .then((providers) => {
      const available = providers.filter((p) => p.available).map((p) => p.id);
      output.appendLine(
        `[CliDiscovery] CLIs disponíveis (${available.length}/${providers.length}): ${available.join(', ') || 'nenhum'}`
      );
      ptyManager.syncWithStore();
      sidebarProvider.refresh();
      const currentPanel = BotHubPanel.getCurrent();
      if (currentPanel) {
        currentPanel.postMessage({ type: 'cli:discovered', providers });
        currentPanel.postMessage({ type: 'bot:sessionsSync', sessions: ptyManager.getSessions() });
      }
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

  const panelDeps: BotHubPanelDeps = {
    extensionUri: context.extensionUri,
    cliDiscovery,
    botStore,
    memoryService,
    ptyManager,
    handoffEngine,
    ensureInitialDiscovery,
    getWorkspaceRoot,
    getWorkspaceName,
    onPanelDisposed: () => {
      sidebarProvider.refresh();
    },
  };

  context.subscriptions.push(
    output,
    sidebarProvider,
    vscode.window.registerTreeDataProvider('multiCliBotHub.launcherView', sidebarProvider),
    botStore.onDidChange(() => {
      ptyManager.syncWithStore();
      sidebarProvider.refresh();
    }),
    ptyManager.onSessionChange(() => {
      sidebarProvider.refresh();
    }),
    vscode.commands.registerCommand('multiCliBotHub.openHub', () => {
      BotHubPanel.createOrShow(panelDeps);
    }),
    vscode.commands.registerCommand('multiCliBotHub.refreshClis', async () => {
      const providers = await cliDiscovery.discoverAll();
      const sessions = ptyManager.syncWithStore();
      sidebarProvider.refresh();

      const currentPanel = BotHubPanel.getCurrent();
      if (currentPanel) {
        currentPanel.postMessage({ type: 'cli:discovered', providers });
        currentPanel.postMessage({ type: 'bot:sessionsSync', sessions });
      }

      const availableNames = providers.filter((p) => p.available).map((p) => p.displayName);
      void vscode.window.showInformationMessage(
        availableNames.length > 0
          ? `Multi-CLI Bot Hub: ${availableNames.length} CLIs detectados (${availableNames.join(', ')}).`
          : 'Multi-CLI Bot Hub: Nenhum CLI suportado encontrado no PATH.'
      );
    }),
    vscode.commands.registerCommand('multiCliBotHub.resetHandoffLock', () => {
      const turnLock = handoffEngine.resetTurnLock();
      const currentPanel = BotHubPanel.getCurrent();
      if (currentPanel) {
        currentPanel.postMessage({ type: 'handoff:turnLockUpdate', turnLock });
      }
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
      const currentPanel = BotHubPanel.getCurrent();
      if (currentPanel) {
        void currentPanel.pushFullState();
      }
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
    new vscode.Disposable(() => {
      void cleanupRuntime();
    })
  );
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

  BotHubPanel.disposeCurrent();

  try {
    await runtime.ptyManager.disposeAll();
  } catch {
    // Best-effort process cleanup
  }

  safeDispose(runtime.handoffEngine);
  safeDispose(runtime.memoryService);
  safeDispose(runtime.botStore);
  safeDispose(runtime.ptyManager);
  safeDispose(runtime.sidebarProvider);
  safeDispose(runtime.output);
}

export async function deactivate(): Promise<void> {
  await cleanupRuntime();
}
