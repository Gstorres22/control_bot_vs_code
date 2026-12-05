import * as vscode from 'vscode';
import type { ExtToWebviewMessage } from '../shared/types';
import {
  BotHubWebviewBridge,
  type BotHubServiceDeps,
} from './BotHubController';

/**
 * Primary VS Code Side Bar / Secondary Side Bar WebviewViewProvider for Multi-CLI Bot Hub.
 * Draggable between the left Primary Side Bar and right Secondary Side Bar just like
 * Claude in VS Code or Grok Bots in Cursor, while keeping bot sessions alive across moves.
 */
export class BotHubViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'multiCliBotHub.hubView';

  private readonly deps: BotHubServiceDeps;
  private currentView: vscode.WebviewView | undefined;
  private bridge: BotHubWebviewBridge | undefined;
  private viewDisposables: vscode.Disposable[] = [];

  constructor(deps: BotHubServiceDeps) {
    this.deps = deps;
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.detachCurrentView();

    this.currentView = webviewView;
    const distWebviewUri = vscode.Uri.joinPath(this.deps.extensionUri, 'dist', 'webview');
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [distWebviewUri],
    };

    this.deps.output.appendLine('[BotHubViewProvider] Side Bar WebviewView resolvida.');
    this.bridge = new BotHubWebviewBridge(webviewView.webview, 'sidebar', this.deps);

    this.viewDisposables.push(
      webviewView.onDidDispose(() => {
        if (this.currentView === webviewView) {
          this.detachCurrentView();
        }
      }),
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible && this.bridge) {
          void this.bridge.pushFullState(false);
        }
      })
    );
  }

  public hasActiveView(): boolean {
    return this.currentView !== undefined && this.bridge !== undefined;
  }

  public postMessage(message: ExtToWebviewMessage): void {
    this.bridge?.postMessage(message);
  }

  public async pushFullState(replayPtyOutput = false): Promise<void> {
    await this.bridge?.pushFullState(replayPtyOutput);
  }

  private detachCurrentView(): void {
    while (this.viewDisposables.length > 0) {
      try {
        this.viewDisposables.pop()?.dispose();
      } catch {
        // Ignore teardown errors
      }
    }

    if (this.bridge) {
      this.bridge.dispose();
      this.bridge = undefined;
    }

    this.currentView = undefined;
  }

  public dispose(): void {
    this.detachCurrentView();
  }
}
