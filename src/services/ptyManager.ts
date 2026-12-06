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
  CopilotLmSession,
  type CopilotLmAdapter,
  type CopilotMemoryReaderLike,
} from './copilotLmSession';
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

export interface SendPromptResult {
  ok: boolean;
  session?: BotSessionSnapshot;
  error?: string;
  /** True when the prompt was queued until the CLI finishes starting / leaves a startup dialog. */
  queued?: boolean;
  /** Interactive prompt currently blocking delivery (e.g. Claude's "trust this folder" dialog). */
  blockedBy?: string;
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
  /** Optional MemoryService used by Copilot vscode.lm sessions to inject .memoria/ context */
  memoryService?: CopilotMemoryReaderLike;
  /** Optional diagnostic logger (wired to VS Code OutputChannel) */
  log?: (line: string) => void;
  /** Injectable Copilot LM adapter for unit tests */
  copilotLmAdapter?: CopilotLmAdapter;
  /** Injectable node-pty loader (defaults to Electron ABI-safe loadNodePty) */
  ptyLoader?: () => PtyLoadResult;
  /** Debounce window before transitioning working -> idle / waiting_input (default 1500ms) */
  workingDebounceMs?: number;
  /** Delay after initial CLI output stabilizes before auto-injecting bootstrap (set <0 to disable, default 1800ms) */
  bootstrapDelayMs?: number;
  /** Duration of the directional 'handoff' avatar animation state (default 2500ms) */
  handoffDurationMs?: number;
  /** Output must be quiet this long before a queued chat prompt is typed into the CLI (default 1200ms) */
  promptReadyQuietMs?: number;
  /**
   * Extra CLI args the hub injects at spawn time (e.g. `--mcp-config` connecting Claude Code to
   * the hub MCP server). Errors are logged and the bot starts without them.
   */
  getHubLaunchArgs?: (bot: BotConfig, provider: CliProviderInfo) => Promise<string[]> | string[];
  /** Roster/protocol text appended to GitHub Copilot (vscode.lm) bots' system preamble */
  getHubRosterText?: (bot: BotConfig) => string;
  /** Delay between writing the prompt text and the Enter key (default 120ms) */
  promptSubmitDelayMs?: number;
  /** If a freshly started CLI prints nothing for this long, queued prompts are sent anyway (default 8000ms) */
  promptSilentStartMs?: number;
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
const DEFAULT_PROMPT_READY_QUIET_MS = 1200;
const DEFAULT_PROMPT_SUBMIT_DELAY_MS = 120;
const DEFAULT_PROMPT_SILENT_START_MS = 8000;
const MAX_OUTPUT_SINCE_INPUT_CHARS = 4000;
const MAX_RECENT_OUTPUT_CHARS = 2000;
const WINDOWS_BLOCKED_SCRIPT_EXTS = ['.ps1', '.psc1', '.psm1', '.psd1'];

// ANSI escape sequence patterns (CSI cursor-forward, CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC, C0 controls)
/* eslint-disable no-control-regex */
const ANSI_CURSOR_FORWARD_REGEX = /\x1B\[(\d*)C/g;
// Cursor moves to another row (CUP `H`/`f`, next-line `E`, line-absolute `d`): full-screen TUIs
// such as Claude Code draw dialogs this way instead of printing `\r\n` between rows.
const ANSI_CURSOR_ROW_MOVE_REGEX = /\x1B\[[\d;]*[HfEd]/g;
const ANSI_CSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_REGEX = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const ANSI_STRING_REGEX = /\x1B[PX^_][\s\S]*?\x1B\\/g;
const ANSI_TWO_BYTE_REGEX = /\x1B[@-Z\\-_]/g;
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
/* eslint-enable no-control-regex */

const WAITING_INPUT_PATTERNS: readonly RegExp[] = [
  /(?:\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\)|\by\/n\b|\byes\/no\b)/i,
  /^(?:.*\b(?:approve|allow)\b.*[\?:]\s*|(?:\[?\d+\]?[.)]\s*)?(?:approve|allow)(?:\s+(?:once|always|all|this|command|tool|edit|edits|action))?)$/i,
  /\b(?:do you want to|would you like to|want to proceed|proceed\?|continue\?|confirm(?:\s|\?|:|$)|press\s+(?:enter|return|any\s+key)|hit\s+enter|enter\s+to\s+(?:confirm|continue)|accept\s+edits?|do you trust)\b/i,
  /\?\s*›/,
  /^[›❯>]\s*(?:yes|no|allow|approve|1\.\s*(?:yes|allow|approve))/i,
  /\[(?:enter|return)\]\s*(?:to\s+)?(?:confirm|continue|accept|proceed)/i,
];

/**
 * Strips ANSI terminal escape sequences and non-printable control characters
 * while preserving readable word spacing (converting CSI cursor-forward `\x1b[nC`
 * emitted by TUI apps like Claude Code / Ink into spaces) and line breaks.
 */
export function stripAnsi(input: string): string {
  if (!input) {
    return '';
  }

  return input
    .replace(ANSI_CURSOR_FORWARD_REGEX, (_match, rawCount: string) => {
      const count = rawCount ? Number.parseInt(rawCount, 10) : 1;
      const clamped = Number.isFinite(count) && count > 0 ? Math.min(count, 4) : 1;
      return ' '.repeat(clamped);
    })
    .replace(ANSI_CURSOR_ROW_MOVE_REGEX, '\n')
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
 * such as `[y/n]`, `(Y/n)`, `Approve`, `Allow`, `Press Enter`, `Enter to confirm`, `Continue?`, `Confirm`, `? ›`.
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
    if (line.length > 260) {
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

function resolveWindowsComSpec(env: NodeJS.ProcessEnv): string {
  const candidate = (env.ComSpec || env.COMSPEC || '').trim();
  if (candidate && candidate.toLowerCase().endsWith('cmd.exe')) {
    return candidate;
  }
  return 'cmd.exe';
}

/**
 * Resolves the exact executable + argument vector to pass to node-pty on Windows (100% CMD-only)
 * or POSIX. Wraps `.cmd`/`.bat` via `cmd.exe /d /s /c` and rejects blocked `.ps1` scripts cleanly.
 */
export function resolveSpawnInvocation(
  provider: Pick<CliProviderInfo, 'spawnCommand' | 'resolvedPath' | 'spawnBaseArgs'>,
  rawFlags: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  /** Hub-injected args (e.g. MCP config) placed before the user's own flags */
  hubArgs: readonly string[] = []
): { command: string; args: string[] } {
  const binary = provider.spawnCommand ?? provider.resolvedPath;
  if (!binary) {
    throw new Error('Caminho do binário CLI não resolvido.');
  }

  const combinedArgs = [
    ...(provider.spawnBaseArgs ?? []),
    ...hubArgs,
    ...parseCliFlags(rawFlags),
  ];

  if (platform === 'win32') {
    const lower = binary.toLowerCase();
    if (WINDOWS_BLOCKED_SCRIPT_EXTS.some((ext) => lower.endsWith(ext))) {
      throw new Error(
        `Execução de script "${binary}" bloqueada: o Multi-CLI Bot Hub opera em modo 100% CMD (utilize .exe, .cmd ou .bat).`
      );
    }
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      const comspec = resolveWindowsComSpec(env);
      return {
        command: comspec,
        args: ['/d', '/s', '/c', binary, ...combinedArgs],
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
  private streamingBusy = false;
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

  public getRecentOutput(): string {
    return this.recentOutput;
  }

  public markStarted(): void {
    this.clearTimers();
    this.alive = true;
    this.streamingBusy = false;
    this.recentOutput = '';
    this.waitingReason = undefined;
    this.handoffTargetId = undefined;
    this.handoffTargetName = undefined;
    this.errorMessage = undefined;
    this.state = 'idle';
    this.lastActivityAt = this.now();
    this.emitChange();
  }

  /**
   * Explicit busy hold used by async streaming providers (e.g. GitHub Copilot vscode.lm)
   * so the avatar stays `working` while waiting for first token and settles cleanly to `idle`.
   */
  public setStreamingBusy(busy: boolean): void {
    if (!this.alive) {
      return;
    }

    this.streamingBusy = busy;
    this.lastActivityAt = this.now();

    if (busy) {
      if (this.quietTimer) {
        clearTimeout(this.quietTimer);
        this.quietTimer = undefined;
      }
      this.waitingReason = undefined;
      if (!this.handoffTimer && this.state !== 'working') {
        this.state = 'working';
        this.emitChange();
      }
      return;
    }

    // Finished streaming turn -> settle promptly to idle unless handoff pulse is active
    if (this.quietTimer) {
      clearTimeout(this.quietTimer);
      this.quietTimer = undefined;
    }
    if (!this.handoffTimer && this.state !== 'idle') {
      this.state = 'idle';
      this.waitingReason = undefined;
      this.emitChange();
    }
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

    if (!this.streamingBusy) {
      this.scheduleQuietCheck();
    }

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
      if (!this.streamingBusy) {
        this.scheduleQuietCheck();
      }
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
      } else if (this.streamingBusy || this.quietTimer) {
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
    this.streamingBusy = false;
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
    this.streamingBusy = false;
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
    this.streamingBusy = false;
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
      if (!this.alive || this.handoffTimer || this.streamingBusy) {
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
  copilotSession?: CopilotLmSession;
  activeModel?: string;
  ptyDisposables: PtyDisposable[];
  stopRequested: boolean;
  bootstrapSent: boolean;
  bootstrapTimer?: ReturnType<typeof setTimeout>;
  generation: number;
  /** Chat prompts waiting for the CLI to become ready for input */
  pendingPrompts: string[];
  promptFlushTimer?: ReturnType<typeof setTimeout>;
  /** Timestamp of the latest PTY output chunk (0 = nothing printed yet in this generation) */
  lastOutputAt: number;
  /** Raw output printed since the user last typed into the terminal (answering a dialog resets it) */
  outputSinceInput: string;
  startedAt: number;
  /** Last dialog reported as blocking queued prompts (avoids repeated logs) */
  blockedBy?: string;
  /** The CLI enabled bracketed paste mode (ESC[?2004h) */
  bracketedPaste: boolean;
  /** Serializes prompt writes (text, pause, Enter) for this bot */
  writeChain: Promise<void>;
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

/**
 * VS Code reports Windows workspace paths with a lowercase drive letter (`g:\repo`), while
 * cmd/PowerShell/Explorer use the canonical uppercase form (`G:\repo`). CLIs that key state
 * by path — notably Claude Code's per-folder trust — treat them as different folders, so a
 * folder already trusted from a normal terminal shows the "trust this folder?" dialog again.
 */
export function normalizeWindowsDriveLetter(targetPath: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') {
    return targetPath;
  }
  return targetPath.replace(/^([a-z]):/, (_m, drive: string) => `${drive.toUpperCase()}:`);
}

function resolveWorkingDirectory(workspaceRoot: string | undefined, platform: NodeJS.Platform): string {
  if (workspaceRoot) {
    try {
      if (fs.statSync(workspaceRoot).isDirectory()) {
        return normalizeWindowsDriveLetter(workspaceRoot, platform);
      }
    } catch {
      // Fallback below
    }
  }
  return os.homedir() || process.cwd();
}

/**
 * Manages native `node-pty` CLI sessions (100% CMD on Windows) and GitHub Copilot
 * VS Code Extension (`vscode.lm`) virtual terminal sessions, raw stdout/stdin streaming
 * for xterm.js, prompt submission, bootstrap injection, real-time Grok avatar state
 * classification, and guaranteed zero-orphan process-tree cleanup.
 */
export class PtyManager implements vscode.Disposable {
  private readonly botStore: BotStoreReadLike;
  private readonly cliDiscovery: CliDiscoveryReadLike;
  private readonly getWorkspaceRoot: () => string | undefined;
  private readonly memoryService?: CopilotMemoryReaderLike;
  private readonly log?: (line: string) => void;
  private readonly copilotLmAdapter?: CopilotLmAdapter;
  private readonly ptyLoader: () => PtyLoadResult;
  private readonly workingDebounceMs: number;
  private readonly bootstrapDelayMs: number;
  private readonly handoffDurationMs: number;
  private readonly promptReadyQuietMs: number;
  private readonly promptSubmitDelayMs: number;
  private readonly promptSilentStartMs: number;
  private readonly getHubLaunchArgs?: PtyManagerOptions['getHubLaunchArgs'];
  private readonly getHubRosterText?: PtyManagerOptions['getHubRosterText'];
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
    this.memoryService = options.memoryService;
    this.log = options.log;
    this.copilotLmAdapter = options.copilotLmAdapter;
    this.ptyLoader = options.ptyLoader ?? (() => loadNodePty());
    this.workingDebounceMs = options.workingDebounceMs ?? DEFAULT_WORKING_DEBOUNCE_MS;
    this.bootstrapDelayMs = options.bootstrapDelayMs ?? DEFAULT_BOOTSTRAP_DELAY_MS;
    this.handoffDurationMs = options.handoffDurationMs ?? DEFAULT_HANDOFF_DURATION_MS;
    this.promptReadyQuietMs = options.promptReadyQuietMs ?? DEFAULT_PROMPT_READY_QUIET_MS;
    this.promptSubmitDelayMs = options.promptSubmitDelayMs ?? DEFAULT_PROMPT_SUBMIT_DELAY_MS;
    this.promptSilentStartMs = options.promptSilentStartMs ?? DEFAULT_PROMPT_SILENT_START_MS;
    this.getHubLaunchArgs = options.getHubLaunchArgs;
    this.getHubRosterText = options.getHubRosterText;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.terminateTree =
      options.terminateTree ??
      ((proc, plat) => terminateProcessTree(proc, { platform: plat }));

    this.syncWithStore();
  }

  private async resolveHubLaunchArgs(bot: BotConfig, provider: CliProviderInfo): Promise<string[]> {
    if (!this.getHubLaunchArgs) {
      return [];
    }
    try {
      return await this.getHubLaunchArgs(bot, provider);
    } catch (error) {
      this.log?.(
        `[PtyManager] Integração com o hub indisponível para ${bot.name} (iniciando sem ela): ${error instanceof Error ? error.message : String(error)}`
      );
      return [];
    }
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
      pendingPrompts: [],
      lastOutputAt: 0,
      outputSinceInput: '',
      startedAt: 0,
      bracketedPaste: false,
      writeChain: Promise.resolve(),
    };

    this.runtimes.set(config.id, runtime);
    return runtime;
  }

  private buildSnapshot(runtime: ManagedBotRuntime): BotSessionSnapshot {
    const view = runtime.tracker.getView();
    const pid = runtime.pty && runtime.pty.pid > 0 ? runtime.pty.pid : undefined;
    return {
      config: { ...runtime.config },
      state: view.state,
      pid,
      lastActivityAt: view.lastActivityAt,
      handoffTargetId: view.handoffTargetId,
      handoffTargetName: view.handoffTargetName,
      waitingReason: view.waitingReason,
      errorMessage: view.errorMessage,
      cliAvailable: this.cliDiscovery.isProviderAvailable(runtime.config.cliProvider),
      activeModel: runtime.activeModel,
    };
  }

  private emitTerminalDiagnostic(botId: string, message: string): void {
    if (this.disposed) {
      return;
    }
    const formatted = message.replace(/\r?\n/g, '\r\n');
    this.dataEmitter.fire({
      botId,
      data: `\r\n\x1b[31m[erro]\x1b[0m ${formatted}\r\n`,
    });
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
          runtime.copilotSession = undefined;
          runtime.activeModel = undefined;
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
    const isCopilotLm =
      bot.cliProvider === 'copilot' || provider?.transport === 'vscode-lm';

    if (isCopilotLm) {
      return this.startCopilotLmBot(bot, runtime, provider, cols, rows);
    }

    if (!provider || !provider.available || !(provider.spawnCommand || provider.resolvedPath)) {
      const msg = `CLI "${bot.cliProvider}" não está disponível no PATH. Instale o CLI e re-escaneie para iniciar ${bot.name}.`;
      this.log?.(`[PtyManager] ${msg}`);
      runtime.tracker.markError(msg);
      this.emitTerminalDiagnostic(botId, msg);
      return this.buildSnapshot(runtime);
    }

    const loadResult = this.ptyLoader();
    if (!loadResult.ok) {
      this.log?.(`[PtyManager] Falha ao carregar node-pty: ${loadResult.error}`);
      runtime.tracker.markError(loadResult.error);
      this.emitTerminalDiagnostic(botId, loadResult.error);
      return this.buildSnapshot(runtime);
    }
    this.log?.(
      `[PtyManager] node-pty carregado (${loadResult.source}: ${loadResult.resolvedPath ?? 'node-pty'}).`
    );

    const dimensions = clampDimensions(cols, rows);
    const cwd = resolveWorkingDirectory(this.getWorkspaceRoot(), this.platform);

    let invocation: { command: string; args: string[] };
    try {
      invocation = resolveSpawnInvocation(
        provider,
        bot.flags,
        this.platform,
        this.env,
        await this.resolveHubLaunchArgs(bot, provider)
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.log?.(`[PtyManager] Erro ao resolver invocação para ${bot.name}: ${msg}`);
      runtime.tracker.markError(msg);
      this.emitTerminalDiagnostic(botId, msg);
      return this.buildSnapshot(runtime);
    }

    // Another startBot() may have spawned this bot while hub launch args were being prepared
    if (runtime.pty || this.disposed) {
      return this.buildSnapshot(runtime);
    }

    const spawnEnv: Record<string, string | undefined> = {
      ...this.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    };
    if (this.platform === 'win32') {
      spawnEnv.ComSpec = resolveWindowsComSpec(this.env);
      spawnEnv.COMSPEC = spawnEnv.ComSpec;
    }

    const generation = ++runtime.generation;
    runtime.stopRequested = false;
    runtime.bootstrapSent = false;
    runtime.copilotSession = undefined;
    runtime.activeModel = undefined;
    this.clearBootstrapTimer(runtime);

    this.log?.(
      `[PtyManager] Spawning ${bot.name}: "${invocation.command}" ${JSON.stringify(invocation.args)} (cwd: ${cwd})`
    );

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
      const msg = `Falha ao iniciar PTY para ${bot.name} (${invocation.command}): ${errMsg}`;
      this.log?.(`[PtyManager] ${msg}`);
      runtime.tracker.markError(msg);
      this.emitTerminalDiagnostic(botId, msg);
      return this.buildSnapshot(runtime);
    }

    runtime.pty = ptyProcess;
    runtime.startedAt = Date.now();
    runtime.lastOutputAt = 0;
    runtime.outputSinceInput = '';
    runtime.blockedBy = undefined;
    runtime.bracketedPaste = false;
    runtime.tracker.markStarted();

    const dataDisposable = ptyProcess.onData((data) => {
      if (this.disposed || runtime.generation !== generation) {
        return;
      }

      runtime.lastOutputAt = Date.now();
      runtime.outputSinceInput = (runtime.outputSinceInput + data).slice(-MAX_OUTPUT_SINCE_INPUT_CHARS);
      const pasteOn = data.lastIndexOf('\x1b[?2004h');
      const pasteOff = data.lastIndexOf('\x1b[?2004l');
      if (pasteOn !== pasteOff) {
        runtime.bracketedPaste = pasteOn > pasteOff;
      }
      runtime.tracker.onOutputChunk(data);
      this.dataEmitter.fire({ botId, data });

      // Queued chat prompts are delivered only once the CLI output settles
      if (runtime.pendingPrompts.length > 0) {
        this.schedulePromptFlush(runtime, generation, this.promptReadyQuietMs);
      }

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
      this.dropPendingPrompts(runtime, `processo encerrado (exitCode=${exitCode})`);
      this.disposePtyListeners(runtime);
      runtime.pty = undefined;

      const wasExpected = runtime.stopRequested;
      runtime.stopRequested = false;
      runtime.tracker.markExited(exitCode, wasExpected);

      this.log?.(
        `[PtyManager] Processo ${bot.name} encerrado (exitCode=${exitCode}, signal=${signal ?? 'none'}, expected=${wasExpected}).`
      );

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

  private async startCopilotLmBot(
    bot: BotConfig,
    runtime: ManagedBotRuntime,
    provider: CliProviderInfo | undefined,
    cols?: number,
    rows?: number
  ): Promise<BotSessionSnapshot> {
    if (!provider || !provider.available) {
      const msg =
        'Extensão GitHub Copilot Chat (github.copilot-chat) não detectada no VS Code. Instale e faça login no GitHub Copilot Chat para iniciar este bot.';
      this.log?.(`[CopilotLM] ${msg}`);
      runtime.tracker.markError(msg);
      this.emitTerminalDiagnostic(bot.id, msg);
      return this.buildSnapshot(runtime);
    }

    const dimensions = clampDimensions(cols, rows);
    const generation = ++runtime.generation;
    runtime.stopRequested = false;
    runtime.bootstrapSent = true; // Copilot LM natively loads .memoria/ context
    this.clearBootstrapTimer(runtime);

    let initBannerDone = false;

    const copilotSession = new CopilotLmSession({
      bot,
      cols: dimensions.cols,
      rows: dimensions.rows,
      memoryService: this.memoryService,
      adapter: this.copilotLmAdapter,
      log: this.log,
      getHubRosterText: this.getHubRosterText ? () => this.getHubRosterText!(bot) : undefined,
      onModelChange: (modelLabel) => {
        if (runtime.generation !== generation) {
          return;
        }
        runtime.activeModel = modelLabel;
        if (!this.disposed && this.runtimes.has(bot.id)) {
          this.sessionEmitter.fire(this.buildSnapshot(runtime));
        }
      },
      onBusyChange: (busy) => {
        if (runtime.generation !== generation) {
          return;
        }
        runtime.tracker.setStreamingBusy(busy);
      },
    });

    runtime.pty = copilotSession;
    runtime.copilotSession = copilotSession;
    runtime.tracker.markStarted();

    const dataDisposable = copilotSession.onData((data) => {
      if (this.disposed || runtime.generation !== generation) {
        return;
      }

      if (initBannerDone) {
        runtime.tracker.onOutputChunk(data);
      }
      this.dataEmitter.fire({ botId: bot.id, data });
    });

    const exitDisposable = copilotSession.onExit(({ exitCode, signal }) => {
      if (runtime.generation !== generation) {
        return;
      }

      this.disposePtyListeners(runtime);
      runtime.pty = undefined;
      runtime.copilotSession = undefined;
      runtime.activeModel = undefined;

      const wasExpected = runtime.stopRequested;
      runtime.stopRequested = false;
      runtime.tracker.markExited(exitCode, wasExpected);

      if (!this.disposed) {
        this.exitEmitter.fire({ botId: bot.id, exitCode, signal });
      }
    });

    runtime.ptyDisposables.push(dataDisposable, exitDisposable);

    try {
      await copilotSession.initialize();
      runtime.activeModel = copilotSession.getActiveModel();
      initBannerDone = true;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const msg = `Falha ao inicializar sessão GitHub Copilot (vscode.lm): ${errMsg}`;
      this.log?.(`[CopilotLM] ${msg}`);
      this.disposePtyListeners(runtime);
      runtime.pty = undefined;
      runtime.copilotSession = undefined;
      runtime.activeModel = undefined;
      runtime.tracker.markError(msg);
      this.emitTerminalDiagnostic(bot.id, msg);
      return this.buildSnapshot(runtime);
    }

    const snapshot = this.buildSnapshot(runtime);
    if (!this.disposed) {
      this.sessionEmitter.fire(snapshot);
    }
    return snapshot;
  }

  public async stopBot(botId: string): Promise<BotSessionSnapshot | undefined> {
    const runtime = this.runtimes.get(botId);
    if (!runtime) {
      return undefined;
    }

    this.clearBootstrapTimer(runtime);
    this.dropPendingPrompts(runtime, 'sessão parada');

    const proc = runtime.pty;
    if (!proc) {
      runtime.copilotSession = undefined;
      runtime.activeModel = undefined;
      runtime.tracker.markStopped();
      return this.buildSnapshot(runtime);
    }

    runtime.stopRequested = true;
    runtime.generation++;
    runtime.pty = undefined;
    runtime.copilotSession = undefined;
    runtime.activeModel = undefined;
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

  /**
   * Sends a user chat prompt cleanly to a bot, auto-starting its session if stopped.
   * Works seamlessly for both native PTY CLIs and GitHub Copilot (`vscode.lm`) sessions.
   */
  public async sendPrompt(botId: string, prompt: string): Promise<SendPromptResult> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      return {
        ok: false,
        session: this.getSession(botId),
        error: 'Digite uma mensagem para enviar ao bot.',
      };
    }

    const bot = this.botStore.getBot(botId);
    if (!bot) {
      return {
        ok: false,
        error: `Bot "${botId}" não encontrado.`,
      };
    }

    if (!this.isRunning(botId)) {
      const started = await this.startBot(botId);
      if (started.state === 'error' || !this.isRunning(botId)) {
        return {
          ok: false,
          session: started,
          error:
            started.errorMessage ??
            `Não foi possível iniciar a sessão de ${bot.name}.`,
        };
      }
    }

    const runtime = this.runtimes.get(botId);
    if (!runtime?.pty) {
      return {
        ok: false,
        session: this.getSession(botId),
        error: `Sessão de ${bot.name} não está ativa.`,
      };
    }

    // Cancel pending auto-bootstrap when the user explicitly initiates the conversation
    this.clearBootstrapTimer(runtime);

    if (runtime.copilotSession) {
      runtime.copilotSession.submitPrompt(cleanPrompt);
      return {
        ok: true,
        session: this.buildSnapshot(runtime),
      };
    }

    // Never type straight into a CLI that is still booting or showing a startup dialog
    // (e.g. Claude's "trust this folder?" whose default answer is "No, exit"): queue the
    // prompt and deliver it once output settles on a normal input prompt.
    runtime.pendingPrompts.push(cleanPrompt);
    const blockedBy = this.getPromptBlocker(runtime);
    if (blockedBy || !this.isReadyForPrompt(runtime)) {
      this.schedulePromptFlush(runtime, runtime.generation, this.promptReadyQuietMs);
      this.log?.(
        `[PtyManager] Prompt para ${bot.name} na fila (${runtime.pendingPrompts.length})` +
          (blockedBy ? ` — aguardando resposta ao prompt interativo: "${blockedBy}"` : ' — CLI ainda iniciando')
      );
      return {
        ok: true,
        queued: true,
        blockedBy,
        session: this.buildSnapshot(runtime),
      };
    }

    const delivered = this.flushPendingPrompts(runtime);
    if (!delivered.ok) {
      return {
        ok: false,
        session: this.buildSnapshot(runtime),
        error: `Falha ao enviar mensagem para ${bot.name}: ${delivered.error}`,
      };
    }
    return {
      ok: true,
      session: this.buildSnapshot(runtime),
    };
  }

  /** Interactive dialog visible at the end of the CLI output that must not receive chat text. */
  private getPromptBlocker(runtime: ManagedBotRuntime): string | undefined {
    if (!runtime.outputSinceInput) {
      return undefined;
    }
    return detectWaitingInputPrompt(runtime.outputSinceInput);
  }

  /** CLI printed its UI and has been quiet long enough (or stayed silent since start). */
  private isReadyForPrompt(runtime: ManagedBotRuntime): boolean {
    const now = Date.now();
    if (runtime.lastOutputAt === 0) {
      return now - runtime.startedAt >= this.promptSilentStartMs;
    }
    return now - runtime.lastOutputAt >= this.promptReadyQuietMs;
  }

  private schedulePromptFlush(
    runtime: ManagedBotRuntime,
    generation: number,
    delayMs: number
  ): void {
    if (runtime.promptFlushTimer) {
      clearTimeout(runtime.promptFlushTimer);
    }
    runtime.promptFlushTimer = setTimeout(() => {
      runtime.promptFlushTimer = undefined;
      if (
        this.disposed ||
        runtime.generation !== generation ||
        !runtime.pty ||
        runtime.pendingPrompts.length === 0
      ) {
        return;
      }

      const blockedBy = this.getPromptBlocker(runtime);
      if (blockedBy) {
        // Wait for the user to answer in the terminal; new output re-schedules this check
        if (runtime.blockedBy !== blockedBy) {
          runtime.blockedBy = blockedBy;
          this.log?.(
            `[PtyManager] ${runtime.config.name}: ${runtime.pendingPrompts.length} mensagem(ns) aguardando resposta ao prompt interativo "${blockedBy}".`
          );
        }
        return;
      }

      if (!this.isReadyForPrompt(runtime)) {
        const waitMs =
          runtime.lastOutputAt === 0
            ? runtime.startedAt + this.promptSilentStartMs - Date.now()
            : runtime.lastOutputAt + this.promptReadyQuietMs - Date.now();
        this.schedulePromptFlush(runtime, generation, Math.max(50, waitMs));
        return;
      }

      const delivered = this.flushPendingPrompts(runtime);
      if (!delivered.ok) {
        this.log?.(
          `[PtyManager] Erro ao enviar mensagens na fila para ${runtime.config.name}: ${delivered.error}`
        );
      }
    }, Math.max(0, delayMs));
  }

  /**
   * Types every queued prompt into the PTY. Text and Enter go in separate writes, spaced by
   * `promptSubmitDelayMs`, so Ink-based TUIs on Windows ConPTY commit the line instead of
   * treating `text\r` as a single pasted chunk.
   */
  private flushPendingPrompts(runtime: ManagedBotRuntime): { ok: boolean; error?: string } {
    const proc = runtime.pty;
    if (!proc) {
      return { ok: false, error: 'sessão não está ativa' };
    }
    // The role/memory bootstrap goes first, through the same submit path, instead of being typed
    // on top of the user's message later by the auto-bootstrap timer.
    if (!runtime.bootstrapSent && this.bootstrapDelayMs >= 0) {
      runtime.bootstrapSent = true;
      this.clearBootstrapTimer(runtime);
      runtime.pendingPrompts.unshift(buildBootstrapPrompt(runtime.config));
    }

    const prompts = runtime.pendingPrompts.splice(0);
    runtime.blockedBy = undefined;
    runtime.outputSinceInput = '';
    const generation = runtime.generation;
    const isCurrent = () => runtime.generation === generation && runtime.pty === proc;

    for (const text of prompts) {
      // One write chain per bot so prompts sent close together never interleave text and Enter
      runtime.writeChain = runtime.writeChain.then(async () => {
        if (!isCurrent()) {
          return;
        }
        runtime.tracker.onUserInput(`${text}\r`);
        // Bracketed paste (enabled by the app via ESC[?2004h) marks exactly where the text ends,
        // so the following Enter submits. Without it, TUIs such as Claude Code treat a long chunk
        // as a paste and swallow an Enter that arrives too soon as a newline.
        const bracketed = runtime.bracketedPaste;
        proc.write(bracketed ? `\x1b[200~${text}\x1b[201~` : text);
        const submitDelay = bracketed
          ? this.promptSubmitDelayMs
          : Math.max(this.promptSubmitDelayMs, Math.min(800, this.promptSubmitDelayMs + text.length * 2));
        await new Promise((resolve) => setTimeout(resolve, submitDelay));
        if (!isCurrent()) {
          return;
        }
        proc.write('\r');
        await new Promise((resolve) => setTimeout(resolve, this.promptSubmitDelayMs));
      }).catch((error) => {
        this.log?.(
          `[PtyManager] Erro ao escrever no PTY de ${runtime.config.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }
    return { ok: true };
  }

  private dropPendingPrompts(runtime: ManagedBotRuntime, reason: string): void {
    if (runtime.promptFlushTimer) {
      clearTimeout(runtime.promptFlushTimer);
      runtime.promptFlushTimer = undefined;
    }
    runtime.blockedBy = undefined;
    if (runtime.pendingPrompts.length > 0) {
      this.log?.(
        `[PtyManager] ${runtime.pendingPrompts.length} mensagem(ns) na fila de ${runtime.config.name} descartada(s): ${reason}.`
      );
      runtime.pendingPrompts = [];
    }
  }

  public write(botId: string, data: string): boolean {
    const runtime = this.runtimes.get(botId);
    if (!runtime?.pty) {
      return false;
    }

    try {
      runtime.tracker.onUserInput(data);
      runtime.pty.write(data);
      // Enter / Esc / Ctrl+C answer or dismiss a CLI dialog: from now on only the CLI's new
      // output decides whether queued chat prompts are still blocked. (xterm's automatic
      // replies to terminal queries, focus events and arrow keys don't count.)
      if (data === '\x1b' || data.includes('\r') || data.includes('\x03')) {
        runtime.outputSinceInput = '';
        if (runtime.lastOutputAt !== 0) {
          runtime.lastOutputAt = Date.now();
        }
        if (runtime.pendingPrompts.length > 0) {
          this.schedulePromptFlush(runtime, runtime.generation, this.promptReadyQuietMs);
        }
      }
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

    if (runtime.copilotSession) {
      runtime.bootstrapSent = true;
      runtime.copilotSession.injectBootstrap();
      return true;
    }

    // Same submit path as chat prompts (readiness gate, bracketed paste, serialized writes)
    runtime.bootstrapSent = true;
    runtime.pendingPrompts.unshift(buildBootstrapPrompt(runtime.config));
    if (!this.getPromptBlocker(runtime) && this.isReadyForPrompt(runtime)) {
      return this.flushPendingPrompts(runtime).ok;
    }
    this.schedulePromptFlush(runtime, runtime.generation, this.promptReadyQuietMs);
    return true;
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
      this.dropPendingPrompts(runtime, 'encerrando sessões');

      const proc = runtime.pty;
      if (proc) {
        runtime.stopRequested = true;
        runtime.generation++;
        runtime.pty = undefined;
        runtime.copilotSession = undefined;
        runtime.activeModel = undefined;
        this.disposePtyListeners(runtime);

        this.trackCleanup(
          this.invokeTerminateTree(proc).finally(() => {
            runtime.stopRequested = false;
            runtime.tracker.markStopped();
          })
        );
      } else {
        runtime.copilotSession = undefined;
        runtime.activeModel = undefined;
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
        !runtime.pty ||
        runtime.copilotSession
      ) {
        return;
      }

      // Guard against colliding with interactive CLI startup modals (e.g. trust/Chrome prompts)
      const pendingPrompt = detectWaitingInputPrompt(runtime.tracker.getRecentOutput());
      if (pendingPrompt) {
        this.log?.(
          `[PtyManager] Auto-bootstrap adiado para ${runtime.config.name}: prompt interativo detectado ("${pendingPrompt}").`
        );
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
