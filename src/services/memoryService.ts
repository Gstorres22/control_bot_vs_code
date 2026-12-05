import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import {
  MEMORY_FILE_NAMES,
  type MemoryFileName,
  type MemorySnapshot,
} from '../shared/types';
import { TypedEventEmitter, tryGetVscode } from './vscodeBridge';

export const MEMORIA_DIR_NAME = '.memoria';
export const GIT_EXCLUDE_ENTRY = '.memoria/';

export const DEFAULT_MEMORY_TEMPLATES: Readonly<Record<MemoryFileName, string>> = {
  'contexto_geral.md': [
    '# Contexto Geral do Workspace',
    '',
    '> Memória compartilhada gerenciada pelo Multi-CLI Bot Hub (`.memoria/`).',
    '> Mantenha este arquivo objetivo para economizar tokens entre agentes.',
    '',
    '## Objetivo Atual',
    '- (Descreva o foco principal da sessão)',
    '',
    '## Arquitetura & Convenções',
    '- ',
    '',
    '## Decisões Registradas',
    '- ',
    '',
  ].join('\n'),
  'handoffs.log': [
    '# Log de Handoffs (.memoria/handoffs.log)',
    '# Formato: [ISO-TIMESTAMP] DE -> PARA (source, depth) | AÇÃO',
    '',
  ].join('\n'),
  'pendencias.md': [
    '# Pendências',
    '',
    '- [ ] (Liste tarefas abertas ou bloqueios pendentes)',
    '',
  ].join('\n'),
};

function isValidMemoryFileName(file: string): file is MemoryFileName {
  return (MEMORY_FILE_NAMES as readonly string[]).includes(file);
}

function emptySnapshot(workspaceRoot?: string): MemorySnapshot {
  return {
    initialized: false,
    workspaceRoot,
    contextoGeral: '',
    handoffsLog: '',
    pendencias: '',
    gitExcluded: false,
    updatedAt: Date.now(),
  };
}

/**
 * Resolves the active `.git/info/exclude` path for a workspace, supporting:
 * - Standard `.git/` directories
 * - Git worktrees / submodules where `.git` is a pointer file (`gitdir: ...`),
 *   including `commondir` indirection for linked worktrees
 * - Non-git workspaces (returns `undefined` safely without throwing)
 */
export async function resolveGitExcludePath(
  workspaceRoot: string
): Promise<string | undefined> {
  const dotGitPath = path.join(workspaceRoot, '.git');
  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(dotGitPath);
  } catch {
    return undefined;
  }

  if (stat.isDirectory()) {
    return path.join(dotGitPath, 'info', 'exclude');
  }

  if (!stat.isFile()) {
    return undefined;
  }

  try {
    const pointerContent = await fs.readFile(dotGitPath, 'utf8');
    const match = pointerContent.match(/^\s*gitdir:\s*(.+?)\s*$/im);
    if (!match || !match[1]) {
      return undefined;
    }

    const resolvedGitDir = path.resolve(workspaceRoot, match[1].trim());

    // Linked git worktrees store shared metadata (including info/exclude) in commondir
    const commonDirFile = path.join(resolvedGitDir, 'commondir');
    try {
      const commonDirStat = await fs.stat(commonDirFile);
      if (commonDirStat.isFile()) {
        const commonDirRel = (await fs.readFile(commonDirFile, 'utf8')).trim();
        if (commonDirRel) {
          const commonDirAbs = path.resolve(resolvedGitDir, commonDirRel);
          return path.join(commonDirAbs, 'info', 'exclude');
        }
      }
    } catch {
      // No commondir file; use resolvedGitDir directly
    }

    return path.join(resolvedGitDir, 'info', 'exclude');
  } catch {
    return undefined;
  }
}

function hasExcludeEntry(content: string, entry: string): boolean {
  const normalizedTarget = entry.trim().replace(/\/+$/, '');
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const normalizedLine = trimmed.replace(/\/+$/, '');
    if (normalizedLine === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether `.memoria/` is already protected in `.git/info/exclude` without modifying disk.
 */
export async function isMemoriaGitExcluded(
  workspaceRoot: string,
  entry: string = GIT_EXCLUDE_ENTRY
): Promise<boolean> {
  const excludePath = await resolveGitExcludePath(workspaceRoot);
  if (!excludePath) {
    return false;
  }

  try {
    const content = await fs.readFile(excludePath, 'utf8');
    return hasExcludeEntry(content, entry);
  } catch {
    return false;
  }
}

/**
 * Idempotently appends `.memoria/` to `.git/info/exclude` so shared bot memory
 * never pollutes `git status` or commits. Returns `false` safely when not in a Git repo.
 */
export async function ensureGitInfoExclude(
  workspaceRoot: string,
  entry: string = GIT_EXCLUDE_ENTRY
): Promise<boolean> {
  const excludePath = await resolveGitExcludePath(workspaceRoot);
  if (!excludePath) {
    return false;
  }

  await fs.mkdir(path.dirname(excludePath), { recursive: true });

  let existing = '';
  try {
    existing = await fs.readFile(excludePath, 'utf8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== 'ENOENT') {
      throw error;
    }
  }

  if (hasExcludeEntry(existing, entry)) {
    return true;
  }

  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const nextContent = `${existing}${prefix}${entry}\n`;
  await fs.writeFile(excludePath, nextContent, 'utf8');
  return true;
}

async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Reads the current `.memoria/` state from disk without mutating files.
 */
export async function readMemoriaSnapshot(
  workspaceRoot?: string
): Promise<MemorySnapshot> {
  if (!workspaceRoot) {
    return emptySnapshot(undefined);
  }

  const memoriaDir = path.join(workspaceRoot, MEMORIA_DIR_NAME);
  let initialized = false;
  try {
    const stat = await fs.stat(memoriaDir);
    initialized = stat.isDirectory();
  } catch {
    initialized = false;
  }

  const [contextoGeral, handoffsLog, pendencias, gitExcluded] = await Promise.all([
    initialized ? readTextIfExists(path.join(memoriaDir, 'contexto_geral.md')) : Promise.resolve(''),
    initialized ? readTextIfExists(path.join(memoriaDir, 'handoffs.log')) : Promise.resolve(''),
    initialized ? readTextIfExists(path.join(memoriaDir, 'pendencias.md')) : Promise.resolve(''),
    isMemoriaGitExcluded(workspaceRoot),
  ]);

  return {
    initialized,
    workspaceRoot,
    contextoGeral,
    handoffsLog,
    pendencias,
    gitExcluded,
    updatedAt: Date.now(),
  };
}

/**
 * Creates `.memoria/` and default templates if missing (never overwriting existing files)
 * and registers `.memoria/` in `.git/info/exclude` idempotently.
 */
export async function initializeMemoriaDirectory(
  workspaceRoot: string
): Promise<MemorySnapshot> {
  const memoriaDir = path.join(workspaceRoot, MEMORIA_DIR_NAME);
  await fs.mkdir(memoriaDir, { recursive: true });

  for (const fileName of MEMORY_FILE_NAMES) {
    const filePath = path.join(memoriaDir, fileName);
    try {
      await fs.writeFile(filePath, DEFAULT_MEMORY_TEMPLATES[fileName], {
        encoding: 'utf8',
        flag: 'wx',
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  await ensureGitInfoExclude(workspaceRoot, GIT_EXCLUDE_ENTRY);
  return readMemoriaSnapshot(workspaceRoot);
}

/**
 * Extension Host service managing `.memoria/` lifecycle, live FileSystemWatcher updates,
 * inline editing, and structured handoff logging.
 */
export class MemoryService implements vscode.Disposable {
  private workspaceRoot?: string;
  private snapshot: MemorySnapshot;
  private watcher?: vscode.FileSystemWatcher;
  private watcherDisposables: vscode.Disposable[] = [];
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private readonly changeEmitter = new TypedEventEmitter<MemorySnapshot>();

  public readonly onDidChange: vscode.Event<MemorySnapshot> = this.changeEmitter.event;

  constructor(workspaceRoot?: string) {
    this.workspaceRoot = workspaceRoot;
    this.snapshot = emptySnapshot(workspaceRoot);
  }

  public getWorkspaceRoot(): string | undefined {
    return this.workspaceRoot;
  }

  public getSnapshot(): MemorySnapshot {
    return { ...this.snapshot };
  }

  public async ensureInitialized(workspaceRoot?: string): Promise<MemorySnapshot> {
    if (workspaceRoot !== undefined) {
      this.workspaceRoot = workspaceRoot;
    }

    if (!this.workspaceRoot) {
      this.snapshot = emptySnapshot(undefined);
      this.changeEmitter.fire(this.getSnapshot());
      return this.getSnapshot();
    }

    this.snapshot = await initializeMemoriaDirectory(this.workspaceRoot);
    this.setupFileWatcher(this.workspaceRoot);
    this.changeEmitter.fire(this.getSnapshot());
    return this.getSnapshot();
  }

  public async readSnapshot(): Promise<MemorySnapshot> {
    this.snapshot = await readMemoriaSnapshot(this.workspaceRoot);
    return this.getSnapshot();
  }

  public async updateFile(
    file: MemoryFileName,
    content: string
  ): Promise<MemorySnapshot> {
    if (!isValidMemoryFileName(file)) {
      throw new Error(`Arquivo de memória inválido: "${String(file)}".`);
    }
    if (!this.workspaceRoot) {
      throw new Error('Nenhum workspace aberto para salvar arquivos em .memoria/.');
    }

    const memoriaDir = path.join(this.workspaceRoot, MEMORIA_DIR_NAME);
    await fs.mkdir(memoriaDir, { recursive: true });
    await fs.writeFile(path.join(memoriaDir, file), content, 'utf8');

    this.snapshot = await readMemoriaSnapshot(this.workspaceRoot);
    this.changeEmitter.fire(this.getSnapshot());
    return this.getSnapshot();
  }

  public async appendHandoffLog(entry: string): Promise<MemorySnapshot> {
    const cleanEntry = entry.replace(/\r?\n+$/g, '').trim();
    if (!cleanEntry || !this.workspaceRoot) {
      return this.getSnapshot();
    }

    const memoriaDir = path.join(this.workspaceRoot, MEMORIA_DIR_NAME);
    const logPath = path.join(memoriaDir, 'handoffs.log');
    await fs.mkdir(memoriaDir, { recursive: true });

    let existing = '';
    try {
      existing = await fs.readFile(logPath, 'utf8');
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        existing = DEFAULT_MEMORY_TEMPLATES['handoffs.log'];
      } else {
        throw error;
      }
    }

    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    const nextContent = `${existing}${prefix}${cleanEntry}\n`;
    await fs.writeFile(logPath, nextContent, 'utf8');

    this.snapshot = await readMemoriaSnapshot(this.workspaceRoot);
    this.changeEmitter.fire(this.getSnapshot());
    return this.getSnapshot();
  }

  public getFilePath(file: MemoryFileName): string | undefined {
    if (!isValidMemoryFileName(file) || !this.workspaceRoot) {
      return undefined;
    }

    const fullPath = path.join(this.workspaceRoot, MEMORIA_DIR_NAME, file);
    if (!fsSync.existsSync(fullPath)) {
      return undefined;
    }
    return fullPath;
  }

  private setupFileWatcher(rootPath: string): void {
    this.disposeWatcher();

    const vscodeApi = tryGetVscode();
    if (!vscodeApi?.workspace?.createFileSystemWatcher || !vscodeApi.RelativePattern) {
      return;
    }

    try {
      const pattern = new vscodeApi.RelativePattern(
        vscodeApi.Uri.file(rootPath),
        `${MEMORIA_DIR_NAME}/**/*`
      );
      const watcher = vscodeApi.workspace.createFileSystemWatcher(pattern);
      this.watcher = watcher;

      const scheduleRefresh = (): void => {
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
        }
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined;
          void this.readSnapshot().then((next) => {
            this.changeEmitter.fire(next);
          });
        }, 120);
      };

      this.watcherDisposables.push(
        watcher.onDidChange(scheduleRefresh),
        watcher.onDidCreate(scheduleRefresh),
        watcher.onDidDelete(scheduleRefresh)
      );
    } catch {
      // Watcher is best-effort if workspace URI cannot be watched
    }
  }

  private disposeWatcher(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }

    while (this.watcherDisposables.length > 0) {
      try {
        this.watcherDisposables.pop()?.dispose();
      } catch {
        // Ignore cleanup errors
      }
    }

    if (this.watcher) {
      try {
        this.watcher.dispose();
      } catch {
        // Ignore cleanup errors
      }
      this.watcher = undefined;
    }
  }

  public dispose(): void {
    this.disposeWatcher();
    this.changeEmitter.dispose();
  }
}
