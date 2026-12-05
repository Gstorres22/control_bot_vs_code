import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { tryGetVscode } from './vscodeBridge';

export interface PtyDisposable {
  dispose(): void;
}

export interface PtyExitData {
  exitCode: number;
  signal?: number;
}

export interface PtyProcess {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly process?: string;
  onData(listener: (data: string) => void): PtyDisposable;
  onExit(listener: (event: PtyExitData) => void): PtyDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause?(): void;
  resume?(): void;
  clear?(): void;
}

export interface PtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  encoding?: string | null;
  useConpty?: boolean;
  handleFlowControl?: boolean;
}

export interface NodePtyModule {
  spawn(file: string, args: string[] | string, options: PtySpawnOptions): PtyProcess;
}

export type PtyLoadSource = 'local' | 'vscode-bundled';

export interface PtyLoadAttempt {
  source: PtyLoadSource;
  target: string;
  error: string;
  isAbiMismatch: boolean;
}

export type PtyLoadResult =
  | {
      ok: true;
      module: NodePtyModule;
      source: PtyLoadSource;
      resolvedPath?: string;
      attempts: PtyLoadAttempt[];
    }
  | {
      ok: false;
      error: string;
      isAbiMismatch: boolean;
      attempts: PtyLoadAttempt[];
    };

export interface PtyLoaderOptions {
  /** Override module loader for unit testing */
  requireFn?: (moduleId: string) => unknown;
  /** Override VS Code installation root (defaults to vscode.env.appRoot) */
  appRoot?: string;
  /** Override filesystem existence check for unit testing */
  existsSync?: (targetPath: string) => boolean;
  /** Whether to reuse cached successful load result (default true when no overrides are passed) */
  useCache?: boolean;
}

const ABI_ERROR_PATTERNS: readonly RegExp[] = [
  /NODE_MODULE_VERSION/i,
  /ERR_DLOPEN_FAILED/i,
  /compiled against a different Node\.js version/i,
  /Module did not self-register/i,
  /dynamic link library \(DLL\) initialization routine failed/i,
  /invalid ELF header/i,
  /mach-o file, but is an incompatible architecture/i,
];

let cachedSuccessResult: Extract<PtyLoadResult, { ok: true }> | undefined;

/**
 * Determines whether a native module load error indicates an Electron/Node ABI mismatch.
 */
export function isElectronAbiError(error: unknown): boolean {
  const errObj = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error ?? '');

  const combined = `${code} ${message}`;
  return ABI_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Returns candidate paths inside VS Code's own installation where its Electron-matched
 * bundled node-pty binary lives.
 */
export function getVscodeBundledPtyCandidates(appRoot: string): string[] {
  const trimmed = appRoot.trim();
  if (!trimmed) {
    return [];
  }

  return [
    path.join(trimmed, 'node_modules.asar.unpacked', 'node-pty'),
    path.join(trimmed, 'node_modules', 'node-pty'),
    path.join(trimmed, 'node_modules.asar', 'node-pty'),
  ];
}

function isValidNodePtyModule(candidate: unknown): candidate is NodePtyModule {
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
    return false;
  }
  const maybeModule = candidate as { spawn?: unknown };
  return typeof maybeModule.spawn === 'function';
}

function defaultRequire(target: string): unknown {
  if (target === 'node-pty') {
    // Externalized in esbuild.config.mjs so runtime resolves the extension's node-pty
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('node-pty');
  }

  const basePath =
    typeof __filename === 'string' && __filename.length > 0
      ? __filename
      : path.join(process.cwd(), 'package.json');
  const dynamicRequire = createRequire(basePath);
  return dynamicRequire(target);
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Clears the cached node-pty load result (useful for tests or post-rebuild retries).
 */
export function resetPtyLoaderCache(): void {
  cachedSuccessResult = undefined;
}

/**
 * Loads `node-pty` safely at runtime with automatic Electron ABI fallback to VS Code's
 * own bundled `node-pty` under `vscode.env.appRoot`.
 */
export function loadNodePty(options: PtyLoaderOptions = {}): PtyLoadResult {
  const hasCustomOverrides = Boolean(
    options.requireFn || options.appRoot !== undefined || options.existsSync
  );
  const useCache = options.useCache ?? !hasCustomOverrides;

  if (useCache && cachedSuccessResult) {
    return cachedSuccessResult;
  }

  const requireFn = options.requireFn ?? defaultRequire;
  const existsSync = options.existsSync ?? fs.existsSync;
  const attempts: PtyLoadAttempt[] = [];

  // 1. Primary attempt: extension's own externalized node-pty dependency
  try {
    const localMod = requireFn('node-pty');
    if (isValidNodePtyModule(localMod)) {
      const success: Extract<PtyLoadResult, { ok: true }> = {
        ok: true,
        module: localMod,
        source: 'local',
        resolvedPath: 'node-pty',
        attempts,
      };
      if (useCache) {
        cachedSuccessResult = success;
      }
      return success;
    }

    attempts.push({
      source: 'local',
      target: 'node-pty',
      error: 'Módulo node-pty carregado não exporta a função spawn().',
      isAbiMismatch: false,
    });
  } catch (error) {
    attempts.push({
      source: 'local',
      target: 'node-pty',
      error: formatErrorMessage(error),
      isAbiMismatch: isElectronAbiError(error),
    });
  }

  // 2. Electron ABI / missing binary fallback: VS Code's own bundled node-pty
  const appRoot = options.appRoot ?? tryGetVscode()?.env?.appRoot;
  if (appRoot) {
    for (const candidatePath of getVscodeBundledPtyCandidates(appRoot)) {
      let pathExists = true;
      try {
        pathExists = existsSync(candidatePath);
      } catch {
        pathExists = false;
      }

      if (!pathExists) {
        continue;
      }

      try {
        const bundledMod = requireFn(candidatePath);
        if (isValidNodePtyModule(bundledMod)) {
          const success: Extract<PtyLoadResult, { ok: true }> = {
            ok: true,
            module: bundledMod,
            source: 'vscode-bundled',
            resolvedPath: candidatePath,
            attempts,
          };
          if (useCache) {
            cachedSuccessResult = success;
          }
          return success;
        }

        attempts.push({
          source: 'vscode-bundled',
          target: candidatePath,
          error: 'Módulo bundled do VS Code não exporta a função spawn().',
          isAbiMismatch: false,
        });
      } catch (error) {
        attempts.push({
          source: 'vscode-bundled',
          target: candidatePath,
          error: formatErrorMessage(error),
          isAbiMismatch: isElectronAbiError(error),
        });
      }
    }
  }

  const anyAbiMismatch = attempts.some((attempt) => attempt.isAbiMismatch);
  const details = attempts
    .map((attempt) => `- [${attempt.source}] ${attempt.target}: ${attempt.error}`)
    .join('\n');

  const diagnostic = anyAbiMismatch
    ? [
        'Falha ao carregar node-pty por incompatibilidade de ABI do Electron (NODE_MODULE_VERSION) e o fallback interno do VS Code não pôde ser carregado.',
        'Execute `npm run rebuild:electron` na raiz da extensão para recompilar o binário nativo do node-pty para a versão do Electron do VS Code.',
        details ? `Detalhes:\n${details}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    : [
        'Não foi possível carregar o módulo nativo `node-pty` nem o fallback interno do VS Code.',
        'Verifique se as dependências foram instaladas (`npm install`) e execute `npm run rebuild:electron` para compilar o binário nativo compatível com o Electron.',
        details ? `Detalhes:\n${details}` : '',
      ]
        .filter(Boolean)
        .join('\n');

  return {
    ok: false,
    error: diagnostic,
    isAbiMismatch: anyAbiMismatch,
    attempts,
  };
}
