import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type * as vscode from 'vscode';
import {
  BOOTSTRAP_MEMORY_DIRECTIVE,
  type BotConfig,
  type BotRuntimeState,
  type BotSessionSnapshot,
  type CliProviderId,
  type CliProviderInfo,
} from '../shared/types';
import {
  loadNodePty,
  type PtyDisposable,
  type PtyLoadResult,
  type PtyProcess,
} from './ptyLoader';
import { TypedEventEmitter } from './vscodeBridge';

export interface PtyDataEvent {
  botId: string;
  data: string;
}

export interface PtyExitEvent {
  botId: string;
  exitCode: number;
  signal?: number;
}

export interface BotStoreReadLike {
  listBots(): BotConfig[];
  getBot(id: string): BotConfig | undefined;
}

export interface CliDiscoveryReadLike {
  getProvider(id: CliProviderId): CliProviderInfo | undefined;
  isProviderAvailable(id: CliProviderId): boolean;
}

export type ProcessTreeKiller = (
  ptyProcess: PtyProcess,
  platform: NodeJS.Platform
) => Promise<void>;

export interface PtyManagerOptions {
  botStore: BotStoreReadLike;
  cliDiscovery: CliDiscoveryReadLike;
  getWorkspaceRoot: () => string | undefined;
  /** Injectable node-pty loader (defaults to Electron ABI-safe loadNodePty) */
  ptyLoader?: () => PtyLoadResult;
  /** Debounce window before transitioning working -> idle / waiting_input (default 1500ms) */
  workingDebounceMs?: number;
  /** Delay after initial CLI output stabilizes before auto-injecting bootstrap (set <0 to disable, default 1800ms) */
  bootstrapDelayMs?: number;
  /** Duration of the directional 'handoff' avatar animation state (default 2500ms) */
  handoffDurationMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Injectable tree terminator for unit testing */
  terminateTree?: ProcessTreeKiller;
}

export interface ProcessCleanupOptions {
  platform?: NodeJS.Platform;
  execTaskkill?: (pid: number) => Promise<void>;
  killProcessGroup?: (pid: number) => void;
}

export interface BotStateView {
  state: BotRuntimeState;
  lastActivityAt: number;
  waitingReason?: string;
  handoffTargetId?: string;
  handoffTargetName?: string;
  errorMessage?: string;
}

export interface BotStateTrackerOptions {
  workingDebounceMs?: number;
  defaultHandoffDurationMs?: number;
  now?: () => number;
  onChange?: (view: BotStateView) => void;
}

const DEFAULT_WORKING_DEBOUNCE_MS = 1500;
const DEFAULT_BOOTSTRAP_DELAY_MS = 1800;
const DEFAULT_HANDOFF_DURATION_MS = 2500;
const MAX_RECENT_OUTPUT_CHARS = 2000;

// ANSI escape sequence patterns (CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC, C0 controls)
/* eslint-disable no-control-regex */
const ANSI_CSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_REGEX = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const ANSI_STRING_REGEX = /\x1B[PX^_][\s\S]*?\x1B\\/g;
const ANSI_TWO_BYTE_REGEX = /\x1B[@-Z\\-_]/g;
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
/* eslint-enable no-control-regex */

const WAITING_INPUT_PATTERNS: readonly RegExp[] = [
  /(?:\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\)|\by\/n\b|\byes\/no\b)/i,
  /^(?:.*\b(?:approve|allow)\b.*[\?:]\s*|(?:\[?\d+\]?[.)]\s*)?(?:approve|allow)(?:\s+(?:once|always|all|this|command|tool|edit|edits|action))?)$/i,
  /\b(?:do you want to|would you like to|want to proceed|proceed\?|continue\?|confirm(?:\s|\?|:|$)|press\s+(?:enter|return|any\s+key)|hit\s+enter|enter\s+to\s+(?:confirm|continue)|accept\s+edits?)\b/i,
  /\?\s*›/,
  /^[›❯>]\s*(?:yes|no|allow|approve|1\.\s*(?:yes|allow|approve))/i,
  /\[(?:enter|return)\]\s*(?:to\s+)?(?:confirm|continue|accept|proceed)/i,
];

/**
 * Strips ANSI terminal escape sequences and non-printable control characters
 * while preserving readable text and line breaks.
 */
export function stripAnsi(input: string): string {
  if (!input) {
    return '';
  }

  return input
    .replace(ANSI_OSC_REGEX, '')
    .replace(ANSI_STRING_REGEX, '')
    .replace(ANSI_CSI_REGEX, '')
    .replace(ANSI_TWO_BYTE_REGEX, '')
    .replace(CONTROL_CHARS_REGEX, '');
}

/**
 * Parses a raw CLI flags string into an argument array, supporting single/double quotes
 * while preserving Windows filesystem backslashes safely.
 */
export function parseCliFlags(rawFlags: string): string[] {
  const input = rawFlags.trim();
  if (!input) {
    return [];
  }

  const args: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let tokenStarted = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        current += input[i + 1];
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "'")) {
      current += input[i + 1];
      tokenStarted = true;
      i++;
      continue;
    }

    current += ch;
    tokenStarted = true;
  }

  if (tokenStarted) {
    args.push(current);
  }

  return args;
}

/**
 * Inspects recent PTY output (ANSI-stripped) for interactive confirmation / input prompts
 * such as `[y/n]`, `(Y/n)`, `Approve`, `Allow`, `Press Enter`, `Continue?`, `Confirm`, `? ›`.
 */
export function detectWaitingInputPrompt(rawOrStrippedText: string): string | undefined {
  const stripped = stripAnsi(rawOrStrippedText);
  if (!stripped.trim()) {
    return undefined;
  }

  const lines = stripped
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return undefined;
  }

  const tailLines = lines.slice(-8);
  for (let i = tailLines.length - 1; i >= 0; i--) {
    const line = tailLines[i];
    if (line.length > 240) {
      continue;
    }
    for (const pattern of WAITING_INPUT_PATTERNS) {
      if (pattern.test(line)) {
        return line.length > 120 ? `${line.slice(0, 117)}...` : line;
      }
    }
  }

  return undefined;
}

/**
 * Builds the concise session bootstrap directive combining the bot's configured role
 * with the mandatory `.memoria/` instruction (RF03 + RF04).
 */
export function buildBootstrapPrompt(bot: Pick<BotConfig, 'name' | 'role'>): string {
  const cleanRole = bot.role.replace(/\s+/g, ' ').trim();
  if (cleanRole) {
    return `[${bot.name}] Papel: ${cleanRole}. ${BOOTSTRAP_MEMORY_DIRECTIVE}`;
  }
  return `[${bot.name}] ${BOOTSTRAP_MEMORY_DIRECTIVE}`;
}

/**
 * Resolves the exact executable + argument vector to pass to node-pty on Windows or POSIX,
 * wrapping `.cmd`/`.bat` via `cmd.exe` and `.ps1` via `powershell.exe` on Windows.
 */
export function resolveSpawnInvocation(
  provider: Pick<CliProviderInfo, 'spawnCommand' | 'resolvedPath' | 'spawnBaseArgs'>,
  rawFlags: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { command: string; args: string[] } {
  const binary = provider.spawnCommand ?? provider.resolvedPath;
  if (!binary) {
    throw new Error('Caminho do binário CLI não resolvido.');
  }

  const combinedArgs = [...(provider.spawnBaseArgs ?? []), ...parseCliFlags(rawFlags)];

  if (platform === 'win32') {
    const lower = binary.toLowerCase();
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
      return {
        command: comspec,
        args: ['/d', '/s', '/c', binary, ...combinedArgs],
      };
    }
    if (lower.endsWith('.ps1')) {
      return {
        command: 'powershell.exe',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', binary, ...combinedArgs],
      };
    }
  }

  return {
    command: binary,
    args: combinedArgs,
  };
}

function defaultExecTaskkill(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { timeout: 3000, windowsHide: true },
      () => {
        // Ignore non-zero exit when process already terminated
        resolve();
      }
    );
  });
}

function defaultKillProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited
    }
  }
}

/**
 * Guaranteed process-tree termination ensuring zero orphan CLI child processes
 * survive when stopping a bot, closing the panel, or deactivating the extension.
 */
export async function terminateProcessTree(
  ptyProcess: PtyProcess,
  options: ProcessCleanupOptions = {}
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const pid = ptyProcess.pid;

  try {
    ptyProcess.kill();
  } catch {
    // Process may have already exited
  }

  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
    return;
  }

  if (platform === 'win32') {
    const execTaskkill = options.execTaskkill ?? defaultExecTaskkill;
    try {
      await execTaskkill(pid);
    } catch {
      // Best-effort cleanup
    }
    return;
  }

  const killGroup = options.killProcessGroup ?? defaultKillProcessGroup;
  try {
    killGroup(pid);
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Pure, deterministic per-bot PTY state machine classifying live output into:
 * `stopped` | `idle` | `working` | `waiting_input` | `handoff` | `error`.
 */
export class BotStateTracker {
  private state: BotRuntimeState = 'stopped';
  private alive = false;
  private lastActivityAt: number;
  private waitingReason?: string;
  private handoffTargetId?: string;
  private handoffTargetName?: string;
  private errorMessage?: string;
  private recentOutput = '';

  private quietTimer?: ReturnType<typeof setTimeout>;
  private handoffTimer?: ReturnType<typeof setTimeout>;

  private readonly workingDebounceMs: number;
  private readonly defaultHandoffDurationMs: number;
  private readonly now: () => number;
  private readonly onChange?: (view: BotStateView) => void;

  constructor(options: BotStateTrackerOptions = {}) {
    this.workingDebounceMs = options.workingDebounceMs ?? DEFAULT_WORKING_DEBOUNCE_MS;
    this.defaultHandoffDurationMs =
      options.defaultHandoffDurationMs ?? DEFAULT_HANDOFF_DURATION_MS;
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange;
    this.lastActivityAt = this.now();
  }

  public getView(): BotStateView {
    return {
      state: this.state,
      lastActivityAt: this.lastActivityAt,
      waitingReason: this.waitingReason,
      handoffTargetId: this.handoffTargetId,
      handoffTargetName: this.handoffTargetName,
      errorMessage: this.errorMessage,
    };
  }

  public markStarted(): void {
    this.clearTimers();
    this.alive = true;
    this.recentOutput = '';
    this.waitingReason = undefined;
    this.handoffTargetId = undefined;
    this.handoffTargetName = undefined;
    this.errorMessage = undefined;
    this.state = 'idle';
    this.lastActivityAt = this.now();
    this.emitChange();
  }

  public onOutputChunk(rawChunk: string): void {
    if (!this.alive) {
      return;
    }

    const stripped = stripAnsi(rawChunk);
    if (stripped.length > 0) {
      this.recentOutput += stripped;
      if (this.recentOutput.length > MAX_RECENT_OUTPUT_CHARS) {
        this.recentOutput = this.recentOutput.slice(-MAX_RECENT_OUTPUT_CHARS);
      }
    }

    this.lastActivityAt = this.now();
    this.errorMessage = undefined;

    const prevState = this.state;
    const prevWaiting = this.waitingReason;
    this.waitingReason = undefined;

    // Preserve active directional handoff animation pulse until its timer expires
    if (!this.handoffTimer) {
      this.state = 'working';
    }

    this.scheduleQuietCheck();

    if (this.state !== prevState || prevWaiting !== undefined) {
      this.emitChange();
    }
  }

  public onUserInput(data: string): void {
    if (!this.alive) {
      return;
    }

    this.lastActivityAt = this.now();

    // If the user confirms/answers a waiting prompt, clear waiting_input promptly
    if (
      this.state === 'waiting_input' &&
      (data.includes('\r') || data.includes('\n') || data === '\x03' || /^[ynYN]$/.test(data))
    ) {
      this.waitingReason = undefined;
      this.recentOutput = '';
      if (!this.handoffTimer) {
        this.state = 'working';
      }
      this.scheduleQuietCheck();
      this.emitChange();
    }
  }

  public triggerHandoff(
    targetBotId: string,
    targetBotName: string,
    durationMs?: number
  ): void {
    if (this.handoffTimer) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = undefined;
    }

    this.lastActivityAt = this.now();
    this.state = 'handoff';
    this.handoffTargetId = targetBotId;
    this.handoffTargetName = targetBotName;
    this.waitingReason = undefined;
    this.emitChange();

    const duration = durationMs ?? this.defaultHandoffDurationMs;
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = undefined;
      this.handoffTargetId = undefined;
      this.handoffTargetName = undefined;

      if (!this.alive) {
        this.state = this.errorMessage ? 'error' : 'stopped';
      } else if (this.quietTimer) {
        this.state = 'working';
      } else {
        const waiting = detectWaitingInputPrompt(this.recentOutput);
        this.waitingReason = waiting;
        this.state = waiting ? 'waiting_input' : 'idle';
      }

      this.lastActivityAt = this.now();
      this.emitChange();
    }, duration);
  }

  public markExited(exitCode: number, expectedStop = false): void {
    this.clearTimers();
    this.alive = false;
    this.recentOutput = '';
    this.waitingReason = undefined;
    this.handoffTargetId = undefined;
    this.handoffTargetName = undefined;
    this.lastActivityAt = this.now();

    if (expectedStop || exitCode === 0) {
      this.state = 'stopped';
      this.errorMessage = undefined;
    } else {
      this.state = 'error';
      this.errorMessage = `Processo CLI encerrado inesperadamente (código ${exitCode}).`;
    }

    this.emitChange();
  }

  public markStopped(): void {
    this.clearTimers();
    this.alive = false;
    this.recentOutput = '';
    this.waitingReason = undefined;
    this.handoffTargetId = undefined;
    this.handoffTargetName = undefined;
    this.errorMessage = undefined;
    this.state = 'stopped';
    this.lastActivityAt = this.now();
    this.emitChange();
  }

  public markError(message: string): void {
    this.clearTimers();
    this.alive = false;
    this.recentOutput = '';
    this.waitingReason = undefined;
    this.handoffTargetId = undefined;
    this.handoffTargetName = undefined;
    this.errorMessage = message;
    this.state = 'error';
    this.lastActivityAt = this.now();
    this.emitChange();
  }

  public dispose(): void {
    this.clearTimers();
  }

  private scheduleQuietCheck(): void {
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
    }

    this.quietTimer = setTimeout(() => {
      this.quietTimer = undefined;
      if (!this.alive || this.handoffTimer) {
        return;
      }

      const waiting = detectWaitingInputPrompt(this.recentOutput);
      const nextState: BotRuntimeState = waiting ? 'waiting_input' : 'idle';
      if (this.state !== nextState || this.waitingReason !== waiting) {
        this.state = nextState;
        this.waitingReason = waiting;
        this.lastActivityAt = this.now();
        this.emitChange();
      }
    }, this.workingDebounceMs);
  }

  private clearTimers(): void {
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
      this.quietTimer = undefined;
    }
    if (this.handoffTimer) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = undefined;
    }
  }

  private emitChange(): void {
    this.onChange?.(this.getView());
  }
}

interface ManagedBotRuntime {
  config: BotConfig;
  tracker: BotStateTracker;
  pty?: PtyProcess;
  ptyDisposables: PtyDisposable[];
  stopRequested: boolean;
  bootstrapSent: boolean;
  bootstrapTimer?: ReturnType<typeof setTimeout>;
  generation: number;
}

function clampDimensions(cols?: number, rows?: number): { cols: number; rows: number } {
  const safeCols =
    typeof cols === 'number' && Number.isFinite(cols)
      ? Math.max(20, Math.min(500, Math.floor(cols)))
      : 120;
  const safeRows =
    typeof rows === 'number' && Number.isFinite(rows)
      ? Math.max(5, Math.min(200, Math.floor(rows)))
      : 32;
  return { cols: safeCols, rows: safeRows };
}

function resolveWorkingDirectory(workspaceRoot?: string): string {
  if (workspaceRoot) {
    try {
      if (fs.statSync(workspaceRoot).isDirectory()) {
        return workspaceRoot;
      }
    } catch {
      // Fallback below
    }
  }
  return os.homedir() || process.cwd();
}

/**
 * Manages native `node-pty` CLI sessions, raw stdout/stdin streaming for xterm.js,
 * automatic bootstrap injection, real-time Grok avatar state classification, and
 * guaranteed zero-orphan process-tree cleanup.
 */
export class PtyManager implements vscode.Disposable {
  private readonly botStore: BotStoreReadLike;
  private readonly cliDiscovery: CliDiscoveryReadLike;
  private readonly getWorkspaceRoot: () => string | undefined;
  private readonly ptyLoader: () => PtyLoadResult;
  private readonly workingDebounceMs: number;
  private readonly bootstrapDelayMs: number;
  private readonly handoffDurationMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly terminateTree: ProcessTreeKiller;

  private readonly runtimes = new Map<string, ManagedBotRuntime>();
  private readonly inFlightCleanups = new Set<Promise<void>>();
  private readonly dataEmitter = new TypedEventEmitter<PtyDataEvent>();
  private readonly exitEmitter = new TypedEventEmitter<PtyExitEvent>();
  private readonly sessionEmitter = new TypedEventEmitter<BotSessionSnapshot>();
  private disposed = false;

  public readonly onPtyData: vscode.Event<PtyDataEvent> = this.dataEmitter.event;
  public readonly onPtyExit: vscode.Event<PtyExitEvent> = this.exitEmitter.event;
  public readonly onSessionChange: vscode.Event<BotSessionSnapshot> =
    this.sessionEmitter.event;

  constructor(options: PtyManagerOptions) {
    this.botStore = options.botStore;
    this.cliDiscovery = options.cliDiscovery;
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.ptyLoader = options.ptyLoader ?? (() => loadNodePty());
    this.workingDebounceMs = options.workingDebounceMs ?? DEFAULT_WORKING_DEBOUNCE_MS;
    this.bootstrapDelayMs = options.bootstrapDelayMs ?? DEFAULT_BOOTSTRAP_DELAY_MS;
    this.handoffDurationMs = options.handoffDurationMs ?? DEFAULT_HANDOFF_DURATION_MS;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.terminateTree =
      options.terminateTree ??
      ((proc, plat) => terminateProcessTree(proc, { platform: plat }));

    this.syncWithStore();
  }

  private getOrCreateRuntime(config: BotConfig): ManagedBotRuntime {
    const existing = this.runtimes.get(config.id);
    if (existing) {
      existing.config = { ...config };
      return existing;
    }

    const runtime: ManagedBotRuntime = {
      config: { ...config },
      tracker: new BotStateTracker({
        workingDebounceMs: this.workingDebounceMs,
        defaultHandoffDurationMs: this.handoffDurationMs,
        onChange: () => {
          if (!this.disposed && this.runtimes.has(config.id)) {
            this.sessionEmitter.fire(this.buildSnapshot(runtime));
          }
        },
      }),
      ptyDisposables: [],
      stopRequested: false,
      bootstrapSent: false,
      generation: 0,
    };

    this.runtimes.set(config.id, runtime);
    return runtime;
  }

  private buildSnapshot(runtime: ManagedBotRuntime): BotSessionSnapshot {
    const view = runtime.tracker.getView();
    return {
      config: { ...runtime.config },
      state: view.state,
      pid: runtime.pty?.pid,
      lastActivityAt: view.lastActivityAt,
      handoffTargetId: view.handoffTargetId,
      handoffTargetName: view.handoffTargetName,
      waitingReason: view.waitingReason,
      errorMessage: view.errorMessage,
      cliAvailable: this.cliDiscovery.isProviderAvailable(runtime.config.cliProvider),
    };
  }

  public syncWithStore(): BotSessionSnapshot[] {
    const bots = this.botStore.listBots();
    const validIds = new Set(bots.map((bot) => bot.id));

    // Remove runtimes whose bot configs were deleted (killing any lingering process)
    for (const [botId, runtime] of [...this.runtimes.entries()]) {
      if (!validIds.has(botId)) {
        this.clearBootstrapTimer(runtime);
        if (runtime.pty) {
          const proc = runtime.pty;
          runtime.pty = undefined;
          this.disposePtyListeners(runtime);
          this.trackCleanup(this.invokeTerminateTree(proc));
        }
        runtime.tracker.dispose();
        this.runtimes.delete(botId);
      }
    }

    // Ensure every configured bot has a tracked runtime entry
    for (const bot of bots) {
      this.getOrCreateRuntime(bot);
    }

    return this.getSessions();
  }

  public getSessions(): BotSessionSnapshot[] {
    const orderedBots = this.botStore.listBots();
    const snapshots: BotSessionSnapshot[] = [];

    for (const bot of orderedBots) {
      const runtime = this.getOrCreateRuntime(bot);
      snapshots.push(this.buildSnapshot(runtime));
    }

    return snapshots;
  }

  public getSession(botId: string): BotSessionSnapshot | undefined {
    const runtime = this.runtimes.get(botId);
    if (runtime) {
      return this.buildSnapshot(runtime);
    }

    const bot = this.botStore.getBot(botId);
    if (!bot) {
      return undefined;
    }

    return this.buildSnapshot(this.getOrCreateRuntime(bot));
  }

  public isRunning(botId: string): boolean {
    const runtime = this.runtimes.get(botId);
    return Boolean(runtime?.pty);
  }

  public async startBot(
    botId: string,
    cols?: number,
    rows?: number
  ): Promise<BotSessionSnapshot> {
    const bot = this.botStore.getBot(botId);
    if (!bot) {
      throw new Error(`Bot "${botId}" não encontrado.`);
    }

    const runtime = this.getOrCreateRuntime(bot);
    if (runtime.pty) {
      return this.buildSnapshot(runtime);
    }

    const provider = this.cliDiscovery.getProvider(bot.cliProvider);
    if (!provider || !provider.available || !(provider.spawnCommand || provider.resolvedPath)) {
      runtime.tracker.markError(
        `CLI "${bot.cliProvider}" não está disponível no PATH. Instale o CLI e re-escaneie para iniciar ${bot.name}.`
      );
      return this.buildSnapshot(runtime);
    }

    const loadResult = this.ptyLoader();
    if (!loadResult.ok) {
      runtime.tracker.markError(loadResult.error);
      return this.buildSnapshot(runtime);
    }

    const dimensions = clampDimensions(cols, rows);
    const cwd = resolveWorkingDirectory(this.getWorkspaceRoot());
    const invocation = resolveSpawnInvocation(provider, bot.flags, this.platform, this.env);
    const spawnEnv: Record<string, string | undefined> = {
      ...this.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    };

    const generation = ++runtime.generation;
    runtime.stopRequested = false;
    runtime.bootstrapSent = false;
    this.clearBootstrapTimer(runtime);

    let ptyProcess: PtyProcess;
    try {
      ptyProcess = loadResult.module.spawn(invocation.command, invocation.args, {
        name: 'xterm-256color',
        cols: dimensions.cols,
        rows: dimensions.rows,
        cwd,
        env: spawnEnv,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      runtime.tracker.markError(
        `Falha ao iniciar PTY para ${bot.name} (${invocation.command}): ${errMsg}`
      );
      return this.buildSnapshot(runtime);
    }

    runtime.pty = ptyProcess;
    runtime.tracker.markStarted();

    const dataDisposable = ptyProcess.onData((data) => {
      if (this.disposed || runtime.generation !== generation) {
        return;
      }

      runtime.tracker.onOutputChunk(data);
      this.dataEmitter.fire({ botId, data });

      // Schedule one-time bootstrap injection once initial CLI banner settles
      if (!runtime.bootstrapSent && this.bootstrapDelayMs >= 0) {
        this.scheduleAutoBootstrap(botId, runtime, generation, this.bootstrapDelayMs);
      }
    });

    const exitDisposable = ptyProcess.onExit(({ exitCode, signal }) => {
      if (runtime.generation !== generation) {
        return;
      }

      this.clearBootstrapTimer(runtime);
      this.disposePtyListeners(runtime);
      runtime.pty = undefined;

      const wasExpected = runtime.stopRequested;
      runtime.stopRequested = false;
      runtime.tracker.markExited(exitCode, wasExpected);

      if (!this.disposed) {
        this.exitEmitter.fire({ botId, exitCode, signal });
      }
    });

    runtime.ptyDisposables.push(dataDisposable, exitDisposable);

    // Fallback bootstrap timer if the CLI waits silently for first input without banner output
    if (this.bootstrapDelayMs >= 0) {
      this.scheduleAutoBootstrap(
        botId,
        runtime,
        generation,
        Math.max(this.bootstrapDelayMs * 2, 2500)
      );
    }

    return this.buildSnapshot(runtime);
  }

  public async stopBot(botId: string): Promise<BotSessionSnapshot | undefined> {
    const runtime = this.runtimes.get(botId);
    if (!runtime) {
      return undefined;
    }

    this.clearBootstrapTimer(runtime);

    const proc = runtime.pty;
    if (!proc) {
      runtime.tracker.markStopped();
      return this.buildSnapshot(runtime);
    }

    runtime.stopRequested = true;
    runtime.generation++;
    runtime.pty = undefined;
    this.disposePtyListeners(runtime);

    await this.trackCleanup(this.invokeTerminateTree(proc));
    runtime.stopRequested = false;
    runtime.tracker.markStopped();
    return this.buildSnapshot(runtime);
  }

  public async restartBot(
    botId: string,
    cols?: number,
    rows?: number
  ): Promise<BotSessionSnapshot> {
    await this.stopBot(botId);
    return this.startBot(botId, cols, rows);
  }

  public write(botId: string, data: string): boolean {
    const runtime = this.runtimes.get(botId);
    if (!runtime?.pty) {
      return false;
    }

    try {
      runtime.tracker.onUserInput(data);
      runtime.pty.write(data);
      return true;
    } catch {
      return false;
    }
  }

  public resize(botId: string, cols: number, rows: number): void {
    const runtime = this.runtimes.get(botId);
    if (!runtime?.pty) {
      return;
    }

    const clamped = clampDimensions(cols, rows);
    try {
      runtime.pty.resize(clamped.cols, clamped.rows);
    } catch {
      // Ignore resize errors if process is tearing down
    }
  }

  public injectBootstrap(botId: string): boolean {
    const runtime = this.runtimes.get(botId);
    if (!runtime?.pty) {
      return false;
    }

    this.clearBootstrapTimer(runtime);
    const prompt = buildBootstrapPrompt(runtime.config);
    try {
      runtime.bootstrapSent = true;
      runtime.pty.write(`${prompt}\r`);
      return true;
    } catch {
      return false;
    }
  }

  public triggerHandoffState(
    fromBotId: string,
    toBotId: string,
    toBotName: string,
    durationMs?: number
  ): void {
    const runtime = this.runtimes.get(fromBotId);
    if (!runtime) {
      return;
    }
    runtime.tracker.triggerHandoff(toBotId, toBotName, durationMs);
  }

  /**
   * Kills all active PTY process trees cleanly (leaving emitters usable if the panel
   * is later reopened during the same VS Code session).
   */
  public async disposeAll(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      this.clearBootstrapTimer(runtime);

      const proc = runtime.pty;
      if (proc) {
        runtime.stopRequested = true;
        runtime.generation++;
        runtime.pty = undefined;
        this.disposePtyListeners(runtime);

        this.trackCleanup(
          this.invokeTerminateTree(proc).finally(() => {
            runtime.stopRequested = false;
            runtime.tracker.markStopped();
          })
        );
      } else {
        runtime.tracker.markStopped();
      }
    }

    while (this.inFlightCleanups.size > 0) {
      await Promise.allSettled([...this.inFlightCleanups]);
    }
  }

  /**
   * Permanent shutdown called on extension deactivation.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    void this.disposeAll();

    for (const runtime of this.runtimes.values()) {
      this.clearBootstrapTimer(runtime);
      runtime.tracker.dispose();
    }

    this.dataEmitter.dispose();
    this.exitEmitter.dispose();
    this.sessionEmitter.dispose();
  }

  private scheduleAutoBootstrap(
    botId: string,
    runtime: ManagedBotRuntime,
    generation: number,
    delayMs: number
  ): void {
    this.clearBootstrapTimer(runtime);
    runtime.bootstrapTimer = setTimeout(() => {
      runtime.bootstrapTimer = undefined;
      if (
        this.disposed ||
        runtime.generation !== generation ||
        runtime.bootstrapSent ||
        !runtime.pty
      ) {
        return;
      }
      this.injectBootstrap(botId);
    }, delayMs);
  }

  private clearBootstrapTimer(runtime: ManagedBotRuntime): void {
    if (runtime.bootstrapTimer) {
      clearTimeout(runtime.bootstrapTimer);
      runtime.bootstrapTimer = undefined;
    }
  }

  private invokeTerminateTree(proc: PtyProcess): Promise<void> {
    try {
      return Promise.resolve(this.terminateTree(proc, this.platform));
    } catch {
      return Promise.resolve();
    }
  }

  private trackCleanup(cleanup: Promise<void>): Promise<void> {
    let tracked!: Promise<void>;
    tracked = cleanup
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        this.inFlightCleanups.delete(tracked);
      });
    this.inFlightCleanups.add(tracked);
    return tracked;
  }

  private disposePtyListeners(runtime: ManagedBotRuntime): void {
    while (runtime.ptyDisposables.length > 0) {
      try {
        runtime.ptyDisposables.pop()?.dispose();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
