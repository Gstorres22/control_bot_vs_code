import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ALL_CLI_PROVIDER_IDS,
  DEFAULT_QUICK_ACTIONS,
  type CliProviderId,
  type CliProviderInfo,
  type QuickAction,
} from '../shared/types';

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
}

export interface CliProviderDefinition {
  id: CliProviderId;
  displayName: string;
  description: string;
  binaryCandidates: string[];
  defaultQuickActions: readonly QuickAction[];
}

export const CLI_PROVIDER_DEFINITIONS: Readonly<Record<CliProviderId, CliProviderDefinition>> = {
  claude: {
    id: 'claude',
    displayName: 'Claude Code',
    description: 'Anthropic Claude Code CLI agêntico no terminal',
    binaryCandidates: ['claude'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  codex: {
    id: 'codex',
    displayName: 'OpenAI Codex CLI',
    description: 'OpenAI Codex CLI para engenharia assistida no terminal',
    binaryCandidates: ['codex'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  copilot: {
    id: 'copilot',
    displayName: 'GitHub Copilot CLI',
    description: 'GitHub Copilot CLI standalone (copilot) ou extensão (gh copilot)',
    binaryCandidates: ['copilot', 'gh copilot'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  antigravity: {
    id: 'antigravity',
    displayName: 'Google Antigravity CLI',
    description: 'Google Antigravity CLI (antigravity ou agy)',
    binaryCandidates: ['antigravity', 'agy'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
  devin: {
    id: 'devin',
    displayName: 'Devin CLI',
    description: 'Cognition Devin CLI agêntico',
    binaryCandidates: ['devin'],
    defaultQuickActions: DEFAULT_QUICK_ACTIONS,
  },
};

const DEFAULT_TIMEOUT_MS = 2000;
const WINDOWS_PRIORITY_EXTS = ['.exe', '.cmd', '.bat', '.com', '.ps1'];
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
 * Builds the prioritized list of executable extensions checked on Windows.
 * Explicitly places .exe/.cmd/.bat/.com/.ps1 first so npm's POSIX shell shims
 * (extensionless files) are never selected ahead of native Windows launchers.
 */
export function getWindowsExecutableExtensions(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const rawPathext = getEnvValueCaseInsensitive(env, 'PATHEXT') ?? '';
  const fromEnv = rawPathext
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1);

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
      return true;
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
 * Resolves an executable binary name against the system PATH on Windows or POSIX.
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
 * Executes a short-lived diagnostic command (e.g. --version or `gh extension list`)
 * with strict timeout handling so CLI discovery never hangs.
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
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      execTarget = getEnvValueCaseInsensitive(env, 'ComSpec') || 'cmd.exe';
      execArgs = ['/d', '/s', '/c', command, ...args];
    } else if (lower.endsWith('.ps1')) {
      execTarget = 'powershell.exe';
      execArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', command, ...args];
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

function buildUnavailableProvider(id: CliProviderId): CliProviderInfo {
  const def = CLI_PROVIDER_DEFINITIONS[id];
  return {
    id: def.id,
    displayName: def.displayName,
    description: def.description,
    binaryCandidates: [...def.binaryCandidates],
    available: false,
    defaultQuickActions: cloneQuickActions(def.defaultQuickActions),
  };
}

async function discoverStandardProvider(
  id: Exclude<CliProviderId, 'copilot'>,
  candidates: readonly string[],
  options: Required<Pick<CliDiscoveryOptions, 'env' | 'platform' | 'timeoutMs' | 'probeVersion' | 'isExecutable' | 'runCommand'>>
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

async function discoverCopilotProvider(
  options: Required<Pick<CliDiscoveryOptions, 'env' | 'platform' | 'timeoutMs' | 'probeVersion' | 'isExecutable' | 'runCommand'>>
): Promise<CliProviderInfo> {
  const def = CLI_PROVIDER_DEFINITIONS.copilot;

  // 1. Prefer standalone `copilot` binary if present
  const standalonePath = await resolveExecutableOnPath('copilot', {
    env: options.env,
    platform: options.platform,
    isExecutable: options.isExecutable,
  });

  if (standalonePath) {
    const version = options.probeVersion
      ? await probeCliVersion(
          standalonePath,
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
      binaryCandidates: [...def.binaryCandidates],
      available: true,
      resolvedPath: standalonePath,
      spawnCommand: standalonePath,
      spawnBaseArgs: [],
      version,
      defaultQuickActions: cloneQuickActions(def.defaultQuickActions),
    };
  }

  // 2. Fallback to GitHub CLI (`gh`) with Copilot extension/subcommand
  const ghPath = await resolveExecutableOnPath('gh', {
    env: options.env,
    platform: options.platform,
    isExecutable: options.isExecutable,
  });

  if (!ghPath) {
    return buildUnavailableProvider('copilot');
  }

  let hasCopilotExtension = false;
  let version: string | undefined;

  try {
    const extList = await options.runCommand(
      ghPath,
      ['extension', 'list'],
      options.timeoutMs,
      options.platform,
      options.env
    );

    if (!extList.timedOut && extList.exitCode === 0) {
      const copilotLine = extList.stdout
        .split(/\r?\n/)
        .find((line) => /\b(?:gh-)?copilot\b/i.test(line));

      if (copilotLine) {
        hasCopilotExtension = true;
        version = parseVersionOutput(copilotLine);
      }
    }
  } catch {
    // Fall through to `gh copilot --help` check
  }

  if (!hasCopilotExtension) {
    try {
      const helpProbe = await options.runCommand(
        ghPath,
        ['copilot', '--help'],
        options.timeoutMs,
        options.platform,
        options.env
      );
      if (!helpProbe.timedOut && helpProbe.exitCode === 0) {
        hasCopilotExtension = true;
      }
    } catch {
      hasCopilotExtension = false;
    }
  }

  if (!hasCopilotExtension) {
    return buildUnavailableProvider('copilot');
  }

  if (!version && options.probeVersion) {
    version = await probeCliVersion(
      ghPath,
      ['copilot'],
      options.timeoutMs,
      options.platform,
      options.env,
      options.runCommand
    );
  }

  return {
    id: def.id,
    displayName: def.displayName,
    description: def.description,
    binaryCandidates: [...def.binaryCandidates],
    available: true,
    resolvedPath: ghPath,
    spawnCommand: ghPath,
    spawnBaseArgs: ['copilot'],
    version,
    defaultQuickActions: cloneQuickActions(def.defaultQuickActions),
  };
}

/**
 * Pure discovery function scanning all supported agentic CLIs in parallel.
 */
export async function discoverCliProviders(
  options: CliDiscoveryOptions = {}
): Promise<CliProviderInfo[]> {
  const resolved = {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    probeVersion: options.probeVersion ?? true,
    isExecutable: options.isExecutable ?? defaultIsExecutable,
    runCommand: options.runCommand ?? defaultCommandRunner,
  };

  const results = await Promise.all(
    ALL_CLI_PROVIDER_IDS.map((id) => {
      if (id === 'copilot') {
        return discoverCopilotProvider(resolved);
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

/**
 * Extension Host service managing system PATH discovery and caching for supported CLIs.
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
    return this.cache.map((provider) => ({
      ...provider,
      binaryCandidates: [...provider.binaryCandidates],
      spawnBaseArgs: provider.spawnBaseArgs ? [...provider.spawnBaseArgs] : undefined,
      defaultQuickActions: cloneQuickActions(provider.defaultQuickActions),
    }));
  }

  public getProvider(id: CliProviderId): CliProviderInfo | undefined {
    const match = this.cache.find((provider) => provider.id === id);
    if (!match) {
      return undefined;
    }
    return {
      ...match,
      binaryCandidates: [...match.binaryCandidates],
      spawnBaseArgs: match.spawnBaseArgs ? [...match.spawnBaseArgs] : undefined,
      defaultQuickActions: cloneQuickActions(match.defaultQuickActions),
    };
  }

  public isProviderAvailable(id: CliProviderId): boolean {
    const match = this.cache.find((provider) => provider.id === id);
    return Boolean(match?.available);
  }
}
