import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ALL_CLI_PROVIDER_IDS,
  DEFAULT_QUICK_ACTIONS,
  type CliProviderId,
  type CliProviderInfo,
  type CliTransport,
  type QuickAction,
} from '../shared/types';
import { tryGetVscode } from './vscodeBridge';

export interface CommandExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
) => Promise<CommandExecResult>;

export type ExecutableChecker = (
  filePath: string,
  platform: NodeJS.Platform
) => Promise<boolean>;

export interface CopilotProbeResult {
  available: boolean;
  extensionId?: string;
  extensionVersion?: string;
  availableModels: string[];
}

export type CopilotExtensionProbe = () => Promise<CopilotProbeResult>;

export interface PathResolutionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isExecutable?: ExecutableChecker;
}

export interface CliDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  probeVersion?: boolean;
  isExecutable?: ExecutableChecker;
  runCommand?: CommandRunner;
  /** Injectable probe for GitHub Copilot VS Code Extension / vscode.lm discovery */
  copilotProbe?: CopilotExtensionProbe;
}

export interface CliProviderDefinition {
  id: CliProviderId;
  displayName: string;
  description: string;
  transport: CliTransport;
  extensionId?: string;
  binaryCandidates: string[];
  defaultQuickActions: readonly QuickAction[];
}

const COPILOT_QUICK_ACTIONS: readonly QuickAction[] = [
  {
    id: 'plan',
    label: '/plan',
    description: 'Alternar modo de planejamento no Copilot (extensão VS Code)',
    input: '/plan\r',
    icon: 'compass',
  },
  {
    id: 'model',
    label: '/model',
    description: 'Listar ou trocar modelo disponível do GitHub Copilot',
    input: '/model\r',
    icon: 'repeat',
  },
  {
    id: 'clear',
    label: '/clear',
    description: 'Limpar histórico da conversa atual no Copilot',
    input: '/clear\r',
    icon: 'trash',
  },
  {
    id: 'ctrl-c',
    label: 'Ctrl+C',
    description: 'Cancelar geração em andamento do Copilot',
    input: '\x03',
    icon: 'stop',
  },
] as const;

export const CLI_PROVIDER_DEFINITIONS: Readonly<Record<CliProviderId, CliProviderDefinition>> = {
  claude: {
    id: 'claude',
    displayName: 'Claude Code',
    description: 'Anthropic Claude Code CLI agêntico no terminal (CMD/PTY)',
    transport: 'pty',
    binaryCandidates: ['claude'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  codex: {
    id: 'codex',
    displayName: 'OpenAI Codex CLI',
    description: 'OpenAI Codex CLI no terminal (CMD/PTY)',
    transport: 'pty',
    binaryCandidates: ['codex'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  copilot: {
    id: 'copilot',
    displayName: 'GitHub Copilot',
    description: 'GitHub Copilot integrado via Extensão do VS Code (vscode.lm)',
    transport: 'vscode-lm',
    extensionId: 'github.copilot-chat',
    binaryCandidates: [],
    defaultQuickActions: COPILOT_QUICK_ACTIONS,
  },
  antigravity: {
    id: 'antigravity',
    displayName: 'Google Antigravity CLI',
    description: 'Google Antigravity CLI (antigravity ou agy via CMD/PTY)',
    transport: 'pty',
    binaryCandidates: ['antigravity', 'agy'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  devin: {
    id: 'devin',
    displayName: 'Devin CLI',
    description: 'Cognition Devin CLI agêntico (CMD/PTY)',
    transport: 'pty',
    binaryCandidates: ['devin'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
};

const DEFAULT_TIMEOUT_MS = 2000;
/** Strict CMD-only executable extensions on Windows (zero script-host policies). */
const WINDOWS_PRIORITY_EXTS = ['.exe', '.cmd', '.bat', '.com'];
const WINDOWS_DISALLOWED_EXTS = new Set(['.ps1', '.psc1', '.psm1', '.psd1']);
// eslint-disable-next-line no-control-regex
const SIMPLE_ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;

function cloneQuickActions(actions: readonly QuickAction[]): QuickAction[] {
  return actions.map((action) => ({ ...action }));
}

function getEnvValueCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  const target = key.toLowerCase();
  for (const [k, value] of Object.entries(env)) {
    if (k.toLowerCase() === target && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Splits the PATH environment variable into clean directory entries for Windows or POSIX.
 */
export function getPathDirectories(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const rawPath = getEnvValueCaseInsensitive(env, 'PATH');
  if (!rawPath) {
    return [];
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const dirs: string[] = [];

  for (const rawEntry of rawPath.split(delimiter)) {
    const trimmed = rawEntry.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!trimmed) {
      continue;
    }
    const dedupeKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    dirs.push(trimmed);
  }

  return dirs;
}

/**
 * Builds the prioritized list of CMD-compatible executable extensions checked on Windows.
 * Explicitly places .exe/.cmd/.bat/.com first and excludes blocked script extensions
 * so discovery is 100% CMD-safe and never picks extensionless POSIX shims.
 */
export function getWindowsExecutableExtensions(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const rawPathext = getEnvValueCaseInsensitive(env, 'PATHEXT') ?? '';
  const fromEnv = rawPathext
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(
      (ext) =>
        ext.startsWith('.') && ext.length > 1 && !WINDOWS_DISALLOWED_EXTS.has(ext)
    );

  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const ext of [...WINDOWS_PRIORITY_EXTS, ...fromEnv]) {
    if (!seen.has(ext)) {
      seen.add(ext);
      ordered.push(ext);
    }
  }

  return ordered;
}

/**
 * Default filesystem check confirming that a candidate path exists, is a regular file,
 * and (on POSIX) carries executable permission bits.
 */
export async function defaultIsExecutable(
  filePath: string,
  platform: NodeJS.Platform
): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (platform === 'win32') {
      const ext = path.win32.extname(filePath).toLowerCase();
      return !WINDOWS_DISALLOWED_EXTS.has(ext);
    }
    if ((stat.mode & 0o111) !== 0) {
      return true;
    }
    try {
      await fs.access(filePath, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

/**
 * Resolves an executable binary name against the system PATH on Windows (CMD-only) or POSIX.
 */
export async function resolveExecutableOnPath(
  commandName: string,
  options: PathResolutionOptions = {}
): Promise<string | undefined> {
  const cleanName = commandName.trim();
  if (!cleanName) {
    return undefined;
  }

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  // Reject disallowed script extensions directly on Windows
  if (platform === 'win32') {
    const explicitExt = pathImpl.extname(cleanName).toLowerCase();
    if (WINDOWS_DISALLOWED_EXTS.has(explicitExt)) {
      return undefined;
    }
  }

  // Direct path provided (contains directory separator)
  if (cleanName.includes('/') || cleanName.includes('\\')) {
    if (await isExecutable(cleanName, platform)) {
      return cleanName;
    }
    if (platform === 'win32' && !pathImpl.extname(cleanName)) {
      for (const ext of getWindowsExecutableExtensions(env)) {
        const candidate = `${cleanName}${ext}`;
        if (await isExecutable(candidate, platform)) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  const dirs = getPathDirectories(env, platform);
  if (dirs.length === 0) {
    return undefined;
  }

  if (platform === 'win32') {
    const exts = getWindowsExecutableExtensions(env);
    const hasKnownExt = exts.includes(pathImpl.extname(cleanName).toLowerCase());

    for (const dir of dirs) {
      if (hasKnownExt) {
        const exactCandidate = pathImpl.join(dir, cleanName);
        if (await isExecutable(exactCandidate, platform)) {
          return exactCandidate;
        }
        continue;
      }

      for (const ext of exts) {
        const candidate = pathImpl.join(dir, `${cleanName}${ext}`);
        if (await isExecutable(candidate, platform)) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  // POSIX resolution
  for (const dir of dirs) {
    const candidate = pathImpl.join(dir, cleanName);
    if (await isExecutable(candidate, platform)) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Executes a short-lived diagnostic command (e.g. --version) using ONLY direct binary
 * execution or `cmd.exe /d /s /c` for Windows batch files, with strict timeout handling.
 */
export async function defaultCommandRunner(
  command: string,
  args: string[],
  timeoutMs: number,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): Promise<CommandExecResult> {
  let execTarget = command;
  let execArgs = args;

  if (platform === 'win32') {
    const lower = command.toLowerCase();
    const ext = path.win32.extname(lower);
    if (WINDOWS_DISALLOWED_EXTS.has(ext)) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Extensão bloqueada no modo CMD-only: ${command}`,
        timedOut: false,
      };
    }
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      execTarget = getEnvValueCaseInsensitive(env, 'ComSpec') || 'cmd.exe';
      execArgs = ['/d', '/s', '/c', command, ...args];
    }
  }

  return new Promise<CommandExecResult>((resolve) => {
    let settled = false;
    const child = execFile(
      execTarget,
      execArgs,
      {
        env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
      (error, stdout, stderr) => {
        if (settled) {
          return;
        }
        settled = true;

        const errWithProps = error as (NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          code?: number | string;
        }) | null;

        const timedOut = Boolean(errWithProps?.killed && errWithProps?.signal);
        const exitCode =
          error === null
            ? 0
            : typeof errWithProps?.code === 'number'
              ? errWithProps.code
              : 1;

        resolve({
          exitCode,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          timedOut,
        });
      }
    );

    // Ensure stdin is closed immediately so interactive CLIs cannot block waiting for input
    child.stdin?.end();
  });
}

/**
 * Extracts a concise human-readable version string from CLI command output.
 */
export function parseVersionOutput(rawOutput: string): string | undefined {
  const cleaned = rawOutput.replace(SIMPLE_ANSI_REGEX, '').trim();
  if (!cleaned) {
    return undefined;
  }

  const firstLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (!firstLine) {
    return undefined;
  }

  const semverMatch = firstLine.match(/\bv?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/);
  if (semverMatch) {
    return semverMatch[0];
  }

  return firstLine.length > 48 ? `${firstLine.slice(0, 45)}...` : firstLine;
}

async function probeCliVersion(
  command: string,
  baseArgs: string[],
  timeoutMs: number,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  runCommand: CommandRunner
): Promise<string | undefined> {
  try {
    const result = await runCommand(
      command,
      [...baseArgs, '--version'],
      timeoutMs,
      platform,
      env
    );
    if (result.timedOut || result.exitCode !== 0) {
      return undefined;
    }
    return parseVersionOutput(result.stdout || result.stderr);
  } catch {
    return undefined;
  }
}

/**
 * Probes GitHub Copilot availability exclusively via the VS Code Extension API
 * (`github.copilot-chat` / `github.copilot` and `vscode.lm.selectChatModels({ vendor: 'copilot' })`).
 * Never inspects system PATH for CLI binaries.
 */
export async function defaultCopilotExtensionProbe(
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<CopilotProbeResult> {
  const vscodeApi = tryGetVscode();
  if (!vscodeApi) {
    return {
      available: false,
      availableModels: [],
    };
  }

  const chatExt = vscodeApi.extensions?.getExtension('github.copilot-chat');
  const coreExt = vscodeApi.extensions?.getExtension('github.copilot');
  const activeExt = chatExt ?? coreExt;
  const extensionId = activeExt?.id;
  const packageJson = activeExt?.packageJSON as { version?: unknown } | undefined;
  const extensionVersion =
    typeof packageJson?.version === 'string' ? packageJson.version : undefined;

  let availableModels: string[] = [];
  if (vscodeApi.lm && typeof vscodeApi.lm.selectChatModels === 'function') {
    try {
      const models = await Promise.race([
        Promise.resolve(vscodeApi.lm.selectChatModels({ vendor: 'copilot' })),
        new Promise<undefined>((resolve) => {
          setTimeout(() => resolve(undefined), Math.max(500, timeoutMs));
        }),
      ]);

      if (Array.isArray(models)) {
        const seen = new Set<string>();
        const collected: string[] = [];
        for (const model of models) {
          const label = (model.family || model.id || model.name || '').trim();
          if (label && !seen.has(label.toLowerCase())) {
            seen.add(label.toLowerCase());
            collected.push(label);
          }
        }
        availableModels = collected;
      }
    } catch {
      // Models may become available after user grants consent on first chat turn
    }
  }

  const available = Boolean(activeExt) || availableModels.length > 0;
  return {
    available,
    extensionId: extensionId ?? (available ? 'github.copilot-chat' : undefined),
    extensionVersion,
    availableModels,
  };
}

function buildUnavailableProvider(id: CliProviderId): CliProviderInfo {
  const def = CLI_PROVIDER_DEFINITIONS[id];
  return {
    id: def.id,
    displayName: def.displayName,
    description: def.description,
    transport: def.transport,
    extensionId: def.extensionId,
    availableModels: def.transport === 'vscode-lm' ? [] : undefined,
    binaryCandidates: [...def.binaryCandidates],
    available: false,
    defaultQuickActions: cloneQuickActions(def.defaultQuickActions),
  };
}

function formatCopilotVersionLabel(probe: CopilotProbeResult): string {
  if (probe.availableModels.length > 0) {
    const preview = probe.availableModels.slice(0, 3).join(', ');
    const extra = probe.availableModels.length > 3 ? `, +${probe.availableModels.length - 3}` : '';
    return `Extensão VS Code (${preview}${extra})`;
  }
  if (probe.extensionVersion) {
    return `Extensão VS Code v${probe.extensionVersion}`;
  }
  return 'Extensão VS Code';
}

async function discoverStandardProvider(
  id: Exclude<CliProviderId, 'copilot'>,
  candidates: readonly string[],
  options: Required<
    Pick<
      CliDiscoveryOptions,
      'env' | 'platform' | 'timeoutMs' | 'probeVersion' | 'isExecutable' | 'runCommand'
    >
  >
): Promise<CliProviderInfo> {
  const def = CLI_PROVIDER_DEFINITIONS[id];

  for (const candidate of candidates) {
    const resolvedPath = await resolveExecutableOnPath(candidate, {
      env: options.env,
      platform: options.platform,
      isExecutable: options.isExecutable,
    });

    if (resolvedPath) {
      const version = options.probeVersion
        ? await probeCliVersion(
            resolvedPath,
            [],
            options.timeoutMs,
            options.platform,
            options.env,
            options.runCommand
          )
        : undefined;

      return {
        id: def.id,
        displayName: def.displayName,
        description: def.description,
        transport: 'pty',
        binaryCandidates: [...def.binaryCandidates],
        available: true,
        resolvedPath,
        spawnCommand: resolvedPath,
        spawnBaseArgs: [],
        version,
        defaultQuickActions: cloneQuickActions(def.defaultQuickActions),
      };
    }
  }

  return buildUnavailableProvider(id);
}

async function discoverCopilotExtensionProvider(
  probeFn: CopilotExtensionProbe
): Promise<CliProviderInfo> {
  const def = CLI_PROVIDER_DEFINITIONS.copilot;

  let probe: CopilotProbeResult;
  try {
    probe = await probeFn();
  } catch {
    return buildUnavailableProvider('copilot');
  }

  if (!probe.available) {
    return buildUnavailableProvider('copilot');
  }

  const extensionId = probe.extensionId || def.extensionId || 'github.copilot-chat';
  return {
    id: def.id,
    displayName: def.displayName,
    description: def.description,
    transport: 'vscode-lm',
    extensionId,
    availableModels: [...probe.availableModels],
    binaryCandidates: [],
    available: true,
    resolvedPath: `vscode://${extensionId}`,
    version: formatCopilotVersionLabel(probe),
    defaultQuickActions: cloneQuickActions(def.defaultQuickActions),
  };
}

/**
 * Pure discovery function scanning native PTY CLIs on PATH (CMD-only on Windows)
 * and GitHub Copilot exclusively via the VS Code Extension / `vscode.lm` API.
 */
export async function discoverCliProviders(
  options: CliDiscoveryOptions = {}
): Promise<CliProviderInfo[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const resolved = {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    timeoutMs,
    probeVersion: options.probeVersion ?? true,
    isExecutable: options.isExecutable ?? defaultIsExecutable,
    runCommand: options.runCommand ?? defaultCommandRunner,
  };
  const copilotProbe =
    options.copilotProbe ?? (() => defaultCopilotExtensionProbe(timeoutMs));

  const results = await Promise.all(
    ALL_CLI_PROVIDER_IDS.map((id) => {
      if (id === 'copilot') {
        return discoverCopilotExtensionProvider(copilotProbe);
      }
      return discoverStandardProvider(
        id,
        CLI_PROVIDER_DEFINITIONS[id].binaryCandidates,
        resolved
      );
    })
  );

  return results;
}

function cloneProviderInfo(provider: CliProviderInfo): CliProviderInfo {
  return {
    ...provider,
    binaryCandidates: [...provider.binaryCandidates],
    spawnBaseArgs: provider.spawnBaseArgs ? [...provider.spawnBaseArgs] : undefined,
    availableModels: provider.availableModels ? [...provider.availableModels] : undefined,
    defaultQuickActions: cloneQuickActions(provider.defaultQuickActions),
  };
}

/**
 * Extension Host service managing CLI PATH discovery and VS Code Copilot extension detection.
 */
export class CliDiscoveryService {
  private cache: CliProviderInfo[] = [];
  private readonly options: CliDiscoveryOptions;

  constructor(options: CliDiscoveryOptions = {}) {
    this.options = options;
  }

  public async discoverAll(): Promise<CliProviderInfo[]> {
    const discovered = await discoverCliProviders(this.options);
    this.cache = discovered;
    return this.getCached();
  }

  public getCached(): CliProviderInfo[] {
    return this.cache.map(cloneProviderInfo);
  }

  public getProvider(id: CliProviderId): CliProviderInfo | undefined {
    const match = this.cache.find((provider) => provider.id === id);
    return match ? cloneProviderInfo(match) : undefined;
  }

  public isProviderAvailable(id: CliProviderId): boolean {
    const match = this.cache.find((provider) => provider.id === id);
    return Boolean(match?.available);
  }
}
