import type * as vscode from 'vscode';

type EventListener<T> = (event: T) => unknown;

/**
 * Lightweight vscode.Event<T>-compatible event emitter that works both inside the
 * VS Code Extension Host and in pure Node.js unit tests without requiring the
 * runtime 'vscode' module.
 */
export class TypedEventEmitter<T> implements vscode.Disposable {
  private readonly listeners = new Set<EventListener<T>>();
  private disposed = false;

  public readonly event: vscode.Event<T> = (
    listener: (e: T) => unknown,
    thisArgs?: unknown,
    disposables?: vscode.Disposable[]
  ): vscode.Disposable => {
    if (this.disposed) {
      return { dispose: () => undefined };
    }

    const bound: EventListener<T> =
      thisArgs !== undefined ? listener.bind(thisArgs) : listener;
    this.listeners.add(bound);

    const subscription: vscode.Disposable = {
      dispose: () => {
        this.listeners.delete(bound);
      },
    };

    if (disposables) {
      disposables.push(subscription);
    }

    return subscription;
  };

  public fire(data: T): void {
    if (this.disposed) {
      return;
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(data);
      } catch {
        // Isolate listener failures to match VS Code EventEmitter semantics
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}

/**
 * Lazily loads the 'vscode' module when running inside the VS Code Extension Host.
 * Returns undefined when imported in standalone Node.js / Vitest environments.
 */
export function tryGetVscode(): typeof vscode | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('vscode') as typeof vscode;
  } catch {
    return undefined;
  }
}
