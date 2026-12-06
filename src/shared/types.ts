/**
 * Shared TypeScript contract between the VS Code Extension Host and the Webview UI.
 * All Extension Host services, Webview controllers, Webview components, and unit tests import from here.
 */

export type CliProviderId = 'claude' | 'codex' | 'copilot' | 'antigravity' | 'devin';

export const ALL_CLI_PROVIDER_IDS: readonly CliProviderId[] = [
  'claude',
  'codex',
  'copilot',
  'antigravity',
  'devin',
] as const;

export interface QuickAction {
  id: string;
  label: string;
  description: string;
  /** Raw string or escape sequence sent directly to PTY stdin (e.g. '/plan\r', '\x1b[Z', '/clear\r', '\x03') */
  input: string;
  icon?: string;
}

export const DEFAULT_QUICK_ACTIONS: readonly QuickAction[] = [
  {
    id: 'plan',
    label: '/plan',
    description: 'Alternar ou iniciar modo de planejamento no CLI',
    input: '/plan\r',
    icon: 'compass',
  },
  {
    id: 'shift-tab',
    label: 'Shift+Tab',
    description: 'Alternar modo operacional nativo (ex.: Auto-Accept / Plan)',
    input: '\x1b[Z',
    icon: 'repeat',
  },
  {
    id: 'clear',
    label: '/clear',
    description: 'Limpar contexto atual na sessão CLI',
    input: '/clear\r',
    icon: 'trash',
  },
  {
    id: 'ctrl-c',
    label: 'Ctrl+C',
    description: 'Interromper execução atual (SIGINT)',
    input: '\x03',
    icon: 'stop',
  },
] as const;

export type CliTransport = 'pty' | 'vscode-lm';

export interface CliProviderInfo {
  id: CliProviderId;
  displayName: string;
  description: string;
  /** Transport used to run this provider: native CLI PTY or VS Code Language Model API */
  transport?: CliTransport;
  /** VS Code extension ID when transport === 'vscode-lm' (e.g. 'github.copilot-chat') */
  extensionId?: string;
  /** Available chat model identifiers/families when transport === 'vscode-lm' */
  availableModels?: string[];
  /** Binary or subcommand candidates searched on PATH (empty for 'vscode-lm' providers) */
  binaryCandidates: string[];
  /** Whether a usable binary or VS Code extension/LM model was detected */
  available: boolean;
  /** Resolved executable path on disk (or 'vscode://<extensionId>' for vscode-lm) when available */
  resolvedPath?: string;
  /** Command invoked to spawn the CLI inside node-pty (usually resolvedPath) */
  spawnCommand?: string;
  /** Leading arguments prepended before user-configured flags */
  spawnBaseArgs?: string[];
  /** Optional version or detected model summary string */
  version?: string;
  /** Default Quick Actions surfaced on terminals running this CLI */
  defaultQuickActions: QuickAction[];
}

export type BotAvatarPreset =
  | 'grok-orb'
  | 'cyber-visor'
  | 'neon-fox'
  | 'pixel-core'
  | 'astro-bot';

export const ALL_BOT_AVATAR_PRESETS: readonly BotAvatarPreset[] = [
  'grok-orb',
  'cyber-visor',
  'neon-fox',
  'pixel-core',
  'astro-bot',
] as const;

export const DEFAULT_BOT_ACCENT_COLORS: readonly string[] = [
  '#38bdf8', // sky cyan
  '#a855f7', // electric violet
  '#34d399', // emerald
  '#f59e0b', // amber
  '#f43f5e', // rose
  '#6366f1', // indigo
] as const;

export type AvatarLookDirection = 'center' | 'left' | 'right' | 'user';

export type BotScope = 'workspace' | 'global';

export interface BotConfig {
  id: string;
  /** Normalized unique handle, always prefixed with '@' (e.g. '@arquiteto') */
  name: string;
  avatar: BotAvatarPreset;
  /** CSS hex accent color (e.g. '#38bdf8') */
  accentColor: string;
  cliProvider: CliProviderId;
  /** Raw startup CLI flags (e.g. '--model sonnet --dangerously-skip-permissions') */
  flags: string;
  /** Concise behavioral role injected during session bootstrap */
  role: string;
  scope: BotScope;
  /** Optional custom quick actions overriding the provider defaults */
  quickActions?: QuickAction[];
}

export type BotCreateInput = Omit<BotConfig, 'id'> & { id?: string };

export type BotUpdateInput = Partial<Omit<BotConfig, 'id'>> & { id: string };

export type BotRuntimeState =
  | 'stopped'
  | 'idle'
  | 'working'
  | 'waiting_input'
  | 'handoff'
  | 'error';

export interface BotSessionSnapshot {
  config: BotConfig;
  state: BotRuntimeState;
  pid?: number;
  lastActivityAt: number;
  /** Target bot ID while state === 'handoff' so the avatar looks toward that peer */
  handoffTargetId?: string;
  /** Target bot handle (e.g. '@coder') while state === 'handoff' */
  handoffTargetName?: string;
  /** Matched interactive confirmation prompt snippet when state === 'waiting_input' */
  waitingReason?: string;
  /** Error message when state === 'error' */
  errorMessage?: string;
  /** Whether the bot's configured CLI provider or VS Code extension is currently available */
  cliAvailable: boolean;
  /** Active model label when running a VS Code Language Model session (e.g. 'gpt-4o') */
  activeModel?: string;
}

/**
 * `user` = manual handoff from the UI, `auto` = `@bot` directive detected in terminal output,
 * `mcp` = bot called the hub MCP tool `send_to_bot`. `auto` and `mcp` count toward the Turn Lock.
 */
export type HandoffSource = 'user' | 'auto' | 'mcp';

export interface HandoffEvent {
  id: string;
  timestamp: number;
  fromBotId?: string;
  fromBotName: string;
  toBotId: string;
  toBotName: string;
  /** Concise 1-line objective action */
  action: string;
  /** Exact laconic command written to the target bot's PTY stdin */
  command: string;
  source: HandoffSource;
  chainDepth: number;
  blockedByTurnLock: boolean;
}

export interface HandoffConfig {
  /** Maximum consecutive bot-to-bot handoffs before Turn Lock blocks execution (default: 2) */
  maxChainedHandoffs: number;
  /** Whether to auto-detect explicit @bot handoff directives in PTY output */
  autoDetectInPty: boolean;
}

export const DEFAULT_HANDOFF_CONFIG: HandoffConfig = {
  maxChainedHandoffs: 2,
  autoDetectInPty: true,
};

export interface TurnLockState {
  chainDepth: number;
  maxChainedHandoffs: number;
  locked: boolean;
  pendingHandoff?: HandoffEvent;
}

export interface HandoffDispatchRequest {
  /** Source bot ID when triggered by a bot; omit for manual user handoff */
  fromBotId?: string;
  /** Target bot ID (either toBotId or toBotHandle must be provided) */
  toBotId?: string;
  /** Target bot @handle (e.g. '@coder') */
  toBotHandle?: string;
  /** Concise 1-line objective action */
  action: string;
  source: HandoffSource;
}

export interface HandoffDispatchResult {
  ok: boolean;
  event?: HandoffEvent;
  turnLock: TurnLockState;
  error?: string;
  /** Delivered to the target's queue: it is still starting or showing a dialog */
  queued?: boolean;
  /** Dialog currently blocking the target (when queued) */
  blockedBy?: string;
}

export type MemoryFileName = 'contexto_geral.md' | 'handoffs.log' | 'pendencias.md';

export const MEMORY_FILE_NAMES: readonly MemoryFileName[] = [
  'contexto_geral.md',
  'handoffs.log',
  'pendencias.md',
] as const;

export const BOOTSTRAP_MEMORY_DIRECTIVE =
  'Leia .memoria/contexto_geral.md antes de agir e atualize .memoria/handoffs.log ao concluir, sem verbosidade.';

export interface MemorySnapshot {
  initialized: boolean;
  workspaceRoot?: string;
  contextoGeral: string;
  handoffsLog: string;
  pendencias: string;
  gitExcluded: boolean;
  updatedAt: number;
}

export type HubLayoutMode = 'focus' | 'stack' | 'split';

export type HubViewMode = 'sidebar' | 'editor';

export interface HubStateSnapshot {
  workspaceName: string;
  workspaceRoot?: string;
  /** Where the Hub Webview is hosted: VS Code Side Bar ('sidebar') or pop-out Editor tab ('editor') */
  viewMode?: HubViewMode;
  providers: CliProviderInfo[];
  sessions: BotSessionSnapshot[];
  handoffConfig: HandoffConfig;
  turnLock: TurnLockState;
  recentHandoffs: HandoffEvent[];
  memory: MemorySnapshot;
}

/** Messages sent from the VS Code Extension Host to the Webview UI */
export type ExtToWebviewMessage =
  | { type: 'hub:state'; state: HubStateSnapshot }
  | { type: 'cli:discovered'; providers: CliProviderInfo[] }
  | { type: 'bot:sessionUpdate'; session: BotSessionSnapshot }
  | { type: 'bot:sessionsSync'; sessions: BotSessionSnapshot[] }
  | { type: 'pty:data'; botId: string; data: string }
  | { type: 'pty:exit'; botId: string; exitCode: number; signal?: number }
  | { type: 'pty:clear'; botId: string }
  | { type: 'handoff:event'; event: HandoffEvent; turnLock: TurnLockState }
  | { type: 'handoff:turnLockUpdate'; turnLock: TurnLockState }
  | { type: 'memory:update'; memory: MemorySnapshot }
  | { type: 'ui:notification'; level: 'info' | 'warning' | 'error'; message: string };

/** Messages sent from the Webview UI to the VS Code Extension Host */
export type WebviewToExtMessage =
  | { type: 'hub:ready' }
  | { type: 'cli:refresh' }
  | { type: 'bot:create'; bot: BotCreateInput }
  | { type: 'bot:update'; bot: BotUpdateInput }
  | { type: 'bot:delete'; botId: string }
  | { type: 'bot:start'; botId: string; cols?: number; rows?: number }
  | { type: 'bot:stop'; botId: string }
  | { type: 'bot:restart'; botId: string; cols?: number; rows?: number }
  | { type: 'bot:bootstrap'; botId: string }
  | { type: 'bot:sendPrompt'; botId: string; prompt: string }
  | { type: 'pty:input'; botId: string; data: string }
  | { type: 'pty:resize'; botId: string; cols: number; rows: number }
  | { type: 'pty:quickAction'; botId: string; actionId?: string; input: string }
  | {
      type: 'handoff:dispatch';
      fromBotId?: string;
      toBotId?: string;
      toBotHandle?: string;
      action: string;
    }
  | { type: 'handoff:approvePending' }
  | { type: 'handoff:resetTurnLock' }
  | { type: 'handoff:updateConfig'; config: Partial<HandoffConfig> }
  | { type: 'memory:refresh' }
  | { type: 'memory:saveFile'; file: MemoryFileName; content: string }
  | { type: 'memory:openInEditor'; file: MemoryFileName };
