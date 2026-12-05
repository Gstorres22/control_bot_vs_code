import * as crypto from 'node:crypto';
import type * as vscode from 'vscode';
import {
  ALL_BOT_AVATAR_PRESETS,
  ALL_CLI_PROVIDER_IDS,
  DEFAULT_BOT_ACCENT_COLORS,
  type BotAvatarPreset,
  type BotConfig,
  type BotCreateInput,
  type BotScope,
  type BotUpdateInput,
  type CliProviderId,
  type CliProviderInfo,
  type QuickAction,
} from '../shared/types';
import { TypedEventEmitter, tryGetVscode } from './vscodeBridge';

export interface BotStoreMemento {
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void> | void;
}

export interface BotStoreContextLike {
  workspaceState: BotStoreMemento;
  globalState: BotStoreMemento;
}

export interface CliAvailabilityLike {
  isProviderAvailable(id: CliProviderId): boolean;
  getCached(): CliProviderInfo[];
}

const WORKSPACE_BOTS_KEY = 'multiCliBotHub.workspaceBots.v1';
const GLOBAL_BOTS_KEY = 'multiCliBotHub.globalBots.v1';
const MAX_HANDLE_LENGTH = 32;

function isValidAvatarPreset(value: unknown): value is BotAvatarPreset {
  return (
    typeof value === 'string' &&
    (ALL_BOT_AVATAR_PRESETS as readonly string[]).includes(value)
  );
}

function isValidCliProviderId(value: unknown): value is CliProviderId {
  return (
    typeof value === 'string' &&
    (ALL_CLI_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

function normalizeScope(value: unknown): BotScope {
  return value === 'global' ? 'global' : 'workspace';
}

function normalizeAccentColor(value: unknown, fallbackIndex = 0): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return DEFAULT_BOT_ACCENT_COLORS[fallbackIndex % DEFAULT_BOT_ACCENT_COLORS.length];
}

function cloneQuickActions(actions?: QuickAction[]): QuickAction[] | undefined {
  if (!actions) {
    return undefined;
  }
  return actions.map((action) => ({ ...action }));
}

function cloneBotConfig(bot: BotConfig): BotConfig {
  return {
    ...bot,
    quickActions: cloneQuickActions(bot.quickActions),
  };
}

/**
 * Normalizes a bot handle so it is always lowercase, trimmed, safe for terminal
 * mention parsing, and prefixed with a single '@'.
 *
 * Examples:
 * - "Arquiteto" -> "@arquiteto"
 * - "  @@Coder 01 " -> "@coder-01"
 */
export function normalizeBotHandle(rawHandle: string): string {
  const withoutAt = rawHandle.trim().replace(/^@+/, '');
  const sanitized = withoutAt
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (!sanitized) {
    throw new Error(
      'Handle do bot inválido. Informe ao menos uma letra ou número (ex.: @arquiteto, @coder).'
    );
  }

  const bounded = sanitized.slice(0, MAX_HANDLE_LENGTH);
  return `@${bounded}`;
}

/**
 * Generates starter bot templates mapped onto currently available CLIs.
 * Returns an empty list if no supported CLI is available on PATH.
 */
export function createStarterTemplates(
  availableProviders: readonly CliProviderId[]
): BotCreateInput[] {
  if (availableProviders.length === 0) {
    return [];
  }

  const pickProvider = (preferred: CliProviderId, fallbackIndex: number): CliProviderId => {
    if (availableProviders.includes(preferred)) {
      return preferred;
    }
    return availableProviders[fallbackIndex % availableProviders.length];
  };

  return [
    {
      name: '@arquiteto',
      avatar: 'grok-orb',
      accentColor: DEFAULT_BOT_ACCENT_COLORS[0],
      cliProvider: pickProvider('claude', 0),
      flags: '',
      role: 'Arquiteto de software focado em planejamento conciso, contratos e revisão estrutural.',
      scope: 'workspace',
    },
    {
      name: '@coder',
      avatar: 'cyber-visor',
      accentColor: DEFAULT_BOT_ACCENT_COLORS[1],
      cliProvider: pickProvider('codex', 1),
      flags: '',
      role: 'Engenheiro de implementação direta, limpa e testável seguindo o plano em .memoria/.',
      scope: 'workspace',
    },
    {
      name: '@revisor',
      avatar: 'neon-fox',
      accentColor: DEFAULT_BOT_ACCENT_COLORS[2],
      cliProvider: pickProvider('copilot', 2),
      flags: '',
      role: 'Revisor de qualidade, segurança e testes, reportando defeitos de forma objetiva.',
      scope: 'workspace',
    },
  ];
}

function sanitizeStoredBot(raw: unknown, fallbackScope: BotScope): BotConfig | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const record = raw as Partial<BotConfig>;
  if (typeof record.id !== 'string' || !record.id.trim()) {
    return undefined;
  }
  if (typeof record.name !== 'string' || !isValidCliProviderId(record.cliProvider)) {
    return undefined;
  }

  try {
    const normalizedName = normalizeBotHandle(record.name);
    return {
      id: record.id.trim(),
      name: normalizedName,
      avatar: isValidAvatarPreset(record.avatar) ? record.avatar : 'grok-orb',
      accentColor: normalizeAccentColor(record.accentColor),
      cliProvider: record.cliProvider,
      flags: typeof record.flags === 'string' ? record.flags.trim() : '',
      role: typeof record.role === 'string' ? record.role.trim() : '',
      scope: record.scope ? normalizeScope(record.scope) : fallbackScope,
      quickActions: Array.isArray(record.quickActions)
        ? cloneQuickActions(record.quickActions)
        : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * Manages BotConfig CRUD persistence in VS Code workspace/global state,
 * enforcing unique normalized `@handle` names and RF01 CLI availability gating.
 */
export class BotStore implements vscode.Disposable {
  private readonly context: BotStoreContextLike;
  private readonly cliDiscovery: CliAvailabilityLike;
  private readonly changeEmitter = new TypedEventEmitter<BotConfig[]>();

  private workspaceBots: BotConfig[] = [];
  private globalBots: BotConfig[] = [];

  public readonly onDidChange: vscode.Event<BotConfig[]> = this.changeEmitter.event;

  constructor(context: BotStoreContextLike, cliDiscovery: CliAvailabilityLike) {
    this.context = context;
    this.cliDiscovery = cliDiscovery;
    this.loadFromStorage();
  }

  private loadFromStorage(): void {
    const rawWorkspace = this.context.workspaceState.get<unknown[]>(WORKSPACE_BOTS_KEY, []);
    const rawGlobal = this.context.globalState.get<unknown[]>(GLOBAL_BOTS_KEY, []);

    const seenIds = new Set<string>();
    const seenHandles = new Set<string>();

    const collect = (items: unknown[], fallbackScope: BotScope): BotConfig[] => {
      if (!Array.isArray(items)) {
        return [];
      }
      const valid: BotConfig[] = [];
      for (const item of items) {
        const bot = sanitizeStoredBot(item, fallbackScope);
        if (!bot) {
          continue;
        }
        const handleKey = bot.name.toLowerCase();
        if (seenIds.has(bot.id) || seenHandles.has(handleKey)) {
          continue;
        }
        seenIds.add(bot.id);
        seenHandles.add(handleKey);
        valid.push(bot);
      }
      return valid;
    };

    this.workspaceBots = collect(rawWorkspace, 'workspace');
    this.globalBots = collect(rawGlobal, 'global');

    // If memento storage is completely empty, import any user-configured settings bots once
    if (this.workspaceBots.length === 0 && this.globalBots.length === 0) {
      const vscodeApi = tryGetVscode();
      const configuredBots = vscodeApi?.workspace
        ?.getConfiguration('multiCliBotHub')
        ?.get<unknown[]>('bots', []);

      if (Array.isArray(configuredBots) && configuredBots.length > 0) {
        for (const rawItem of configuredBots) {
          const bot = sanitizeStoredBot(rawItem, 'workspace');
          if (!bot) {
            continue;
          }
          const handleKey = bot.name.toLowerCase();
          if (seenIds.has(bot.id) || seenHandles.has(handleKey)) {
            continue;
          }
          seenIds.add(bot.id);
          seenHandles.add(handleKey);
          if (bot.scope === 'global') {
            this.globalBots.push(bot);
          } else {
            this.workspaceBots.push(bot);
          }
        }
      }
    }
  }

  private async persist(): Promise<void> {
    await Promise.all([
      Promise.resolve(
        this.context.workspaceState.update(
          WORKSPACE_BOTS_KEY,
          this.workspaceBots.map(cloneBotConfig)
        )
      ),
      Promise.resolve(
        this.context.globalState.update(
          GLOBAL_BOTS_KEY,
          this.globalBots.map(cloneBotConfig)
        )
      ),
    ]);
  }

  private allBotsInternal(): BotConfig[] {
    return [...this.workspaceBots, ...this.globalBots];
  }

  private assertUniqueHandle(normalizedHandle: string, excludeBotId?: string): void {
    const targetKey = normalizedHandle.toLowerCase();
    const conflict = this.allBotsInternal().find(
      (bot) => bot.id !== excludeBotId && bot.name.toLowerCase() === targetKey
    );
    if (conflict) {
      throw new Error(
        `Já existe um bot registrado com o handle ${normalizedHandle}. Escolha um handle único.`
      );
    }
  }

  private assertProviderAvailable(providerId: CliProviderId): void {
    if (!isValidCliProviderId(providerId)) {
      throw new Error(`Provedor CLI desconhecido: "${String(providerId)}".`);
    }
    if (!this.cliDiscovery.isProviderAvailable(providerId)) {
      if (providerId === 'copilot') {
        throw new Error(
          'A extensão GitHub Copilot Chat (github.copilot-chat) não foi detectada no VS Code. Instale e autentique o GitHub Copilot Chat para criar bots Copilot.'
        );
      }
      throw new Error(
        `O CLI "${providerId}" não está instalado ou disponível no PATH. Apenas CLIs detectados podem ser usados para criar bots.`
      );
    }
  }

  public listBots(): BotConfig[] {
    return this.allBotsInternal().map(cloneBotConfig);
  }

  public getBot(id: string): BotConfig | undefined {
    const match = this.allBotsInternal().find((bot) => bot.id === id);
    return match ? cloneBotConfig(match) : undefined;
  }

  public getBotByHandle(handle: string): BotConfig | undefined {
    let normalized: string;
    try {
      normalized = normalizeBotHandle(handle);
    } catch {
      return undefined;
    }
    const targetKey = normalized.toLowerCase();
    const match = this.allBotsInternal().find(
      (bot) => bot.name.toLowerCase() === targetKey
    );
    return match ? cloneBotConfig(match) : undefined;
  }

  public async createBot(input: BotCreateInput): Promise<BotConfig> {
    this.assertProviderAvailable(input.cliProvider);

    const normalizedHandle = normalizeBotHandle(input.name);
    this.assertUniqueHandle(normalizedHandle);

    const id = input.id?.trim() || crypto.randomUUID();
    if (this.allBotsInternal().some((bot) => bot.id === id)) {
      throw new Error(`Já existe um bot com o ID "${id}".`);
    }

    const totalCount = this.workspaceBots.length + this.globalBots.length;
    const scope = normalizeScope(input.scope);
    const bot: BotConfig = {
      id,
      name: normalizedHandle,
      avatar: isValidAvatarPreset(input.avatar) ? input.avatar : 'grok-orb',
      accentColor: normalizeAccentColor(input.accentColor, totalCount),
      cliProvider: input.cliProvider,
      flags: (input.flags ?? '').trim(),
      role: (input.role ?? '').trim(),
      scope,
      quickActions: cloneQuickActions(input.quickActions),
    };

    if (scope === 'global') {
      this.globalBots.push(bot);
    } else {
      this.workspaceBots.push(bot);
    }

    await this.persist();
    this.changeEmitter.fire(this.listBots());
    return cloneBotConfig(bot);
  }

  public async updateBot(input: BotUpdateInput): Promise<BotConfig> {
    const wsIndex = this.workspaceBots.findIndex((bot) => bot.id === input.id);
    const globalIndex =
      wsIndex === -1 ? this.globalBots.findIndex((bot) => bot.id === input.id) : -1;

    if (wsIndex === -1 && globalIndex === -1) {
      throw new Error(`Bot "${input.id}" não encontrado.`);
    }

    const existing =
      wsIndex !== -1 ? this.workspaceBots[wsIndex] : this.globalBots[globalIndex];

    const nextProvider = input.cliProvider ?? existing.cliProvider;
    if (input.cliProvider !== undefined && input.cliProvider !== existing.cliProvider) {
      this.assertProviderAvailable(nextProvider);
    }

    const nextName =
      input.name !== undefined ? normalizeBotHandle(input.name) : existing.name;
    this.assertUniqueHandle(nextName, existing.id);

    const nextScope = input.scope !== undefined ? normalizeScope(input.scope) : existing.scope;
    const updated: BotConfig = {
      id: existing.id,
      name: nextName,
      avatar:
        input.avatar !== undefined && isValidAvatarPreset(input.avatar)
          ? input.avatar
          : existing.avatar,
      accentColor:
        input.accentColor !== undefined
          ? normalizeAccentColor(input.accentColor)
          : existing.accentColor,
      cliProvider: nextProvider,
      flags: input.flags !== undefined ? input.flags.trim() : existing.flags,
      role: input.role !== undefined ? input.role.trim() : existing.role,
      scope: nextScope,
      quickActions:
        input.quickActions !== undefined
          ? cloneQuickActions(input.quickActions)
          : cloneQuickActions(existing.quickActions),
    };

    if (existing.scope === nextScope) {
      if (wsIndex !== -1) {
        this.workspaceBots[wsIndex] = updated;
      } else {
        this.globalBots[globalIndex] = updated;
      }
    } else {
      if (wsIndex !== -1) {
        this.workspaceBots.splice(wsIndex, 1);
        this.globalBots.push(updated);
      } else {
        this.globalBots.splice(globalIndex, 1);
        this.workspaceBots.push(updated);
      }
    }

    await this.persist();
    this.changeEmitter.fire(this.listBots());
    return cloneBotConfig(updated);
  }

  public async deleteBot(id: string): Promise<boolean> {
    const wsIndex = this.workspaceBots.findIndex((bot) => bot.id === id);
    if (wsIndex !== -1) {
      this.workspaceBots.splice(wsIndex, 1);
      await this.persist();
      this.changeEmitter.fire(this.listBots());
      return true;
    }

    const globalIndex = this.globalBots.findIndex((bot) => bot.id === id);
    if (globalIndex !== -1) {
      this.globalBots.splice(globalIndex, 1);
      await this.persist();
      this.changeEmitter.fire(this.listBots());
      return true;
    }

    return false;
  }

  public getStarterTemplates(): BotCreateInput[] {
    const availableProviders = this.cliDiscovery
      .getCached()
      .filter((provider) => provider.available)
      .map((provider) => provider.id);
    return createStarterTemplates(availableProviders);
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}
