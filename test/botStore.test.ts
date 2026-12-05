import { describe, expect, it } from 'vitest';
import {
  BotStore,
  createStarterTemplates,
  normalizeBotHandle,
  type BotStoreContextLike,
  type BotStoreMemento,
  type CliAvailabilityLike,
} from '../src/services/botStore';
import {
  DEFAULT_QUICK_ACTIONS,
  type BotConfig,
  type CliProviderId,
  type CliProviderInfo,
} from '../src/shared/types';

function createMemoryMemento(initial: Record<string, unknown> = {}): BotStoreMemento {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    get<T>(key: string, defaultValue?: T): T {
      if (store.has(key)) {
        return store.get(key) as T;
      }
      return defaultValue as T;
    },
    async update(key: string, value: unknown): Promise<void> {
      store.set(key, value);
    },
  };
}

function createMockDiscovery(availableIds: CliProviderId[]): CliAvailabilityLike {
  const availableSet = new Set(availableIds);
  const providers: CliProviderInfo[] = (
    ['claude', 'codex', 'copilot', 'antigravity', 'devin'] as CliProviderId[]
  ).map((id) => ({
    id,
    displayName: id,
    description: id,
    binaryCandidates: [id],
    available: availableSet.has(id),
    resolvedPath: availableSet.has(id) ? `/usr/bin/${id}` : undefined,
    spawnCommand: availableSet.has(id) ? `/usr/bin/${id}` : undefined,
    spawnBaseArgs: [],
    defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
  }));

  return {
    isProviderAvailable(id: CliProviderId): boolean {
      return availableSet.has(id);
    },
    getCached(): CliProviderInfo[] {
      return providers;
    },
  };
}

function createContext(): BotStoreContextLike {
  return {
    workspaceState: createMemoryMemento(),
    globalState: createMemoryMemento(),
  };
}

describe('botStore — normalizeBotHandle & starter templates', () => {
  it('normalizes handles to lowercase @handle format and strips invalid characters', () => {
    expect(normalizeBotHandle('Arquiteto')).toBe('@arquiteto');
    expect(normalizeBotHandle('  @@Coder 01  ')).toBe('@coder-01');
    expect(normalizeBotHandle('Revisor_QA!')).toBe('@revisor_qa');
    expect(normalizeBotHandle('a'.repeat(50))).toHaveLength(33); // '@' + 32 chars
  });

  it('rejects empty or symbol-only handles', () => {
    expect(() => normalizeBotHandle('')).toThrow(/Handle do bot inválido/i);
    expect(() => normalizeBotHandle('@@@ --- !!!')).toThrow(/Handle do bot inválido/i);
  });

  it('creates starter templates mapped only to available CLIs', () => {
    expect(createStarterTemplates([])).toEqual([]);

    const templates = createStarterTemplates(['claude', 'antigravity']);
    expect(templates).toHaveLength(3);
    expect(templates.every((t) => ['claude', 'antigravity'].includes(t.cliProvider))).toBe(
      true
    );
    expect(templates[0].cliProvider).toBe('claude');
  });
});

describe('botStore — BotStore CRUD, uniqueness, and RF01 CLI availability gating', () => {
  it('creates, reads, updates, moves scope, and deletes bots while firing change events', async () => {
    const context = createContext();
    const discovery = createMockDiscovery(['claude', 'codex']);
    const store = new BotStore(context, discovery);

    const events: BotConfig[][] = [];
    const sub = store.onDidChange((bots) => events.push(bots));

    const created = await store.createBot({
      name: 'Arquiteto Principal',
      avatar: 'grok-orb',
      accentColor: '#38bdf8',
      cliProvider: 'claude',
      flags: '  --model sonnet  ',
      role: '  Planejar arquitetura  ',
      scope: 'workspace',
    });

    expect(created.name).toBe('@arquiteto-principal');
    expect(created.flags).toBe('--model sonnet');
    expect(created.role).toBe('Planejar arquitetura');
    expect(store.getBot(created.id)?.name).toBe('@arquiteto-principal');
    expect(store.getBotByHandle('ARQUITETO PRINCIPAL')?.id).toBe(created.id);

    const updated = await store.updateBot({
      id: created.id,
      name: '@arquiteto',
      cliProvider: 'codex',
      scope: 'global',
      flags: '--full-auto',
    });

    expect(updated.name).toBe('@arquiteto');
    expect(updated.cliProvider).toBe('codex');
    expect(updated.scope).toBe('global');
    expect(store.listBots()).toHaveLength(1);

    const deleted = await store.deleteBot(created.id);
    expect(deleted).toBe(true);
    expect(await store.deleteBot('non-existent')).toBe(false);
    expect(store.listBots()).toEqual([]);
    expect(events).toHaveLength(3);

    sub.dispose();
    store.dispose();
  });

  it('enforces unique normalized @handles across workspace and global scopes', async () => {
    const store = new BotStore(createContext(), createMockDiscovery(['claude', 'codex']));

    const first = await store.createBot({
      name: '@coder',
      avatar: 'cyber-visor',
      accentColor: '#a855f7',
      cliProvider: 'claude',
      flags: '',
      role: 'Dev',
      scope: 'workspace',
    });

    await expect(
      store.createBot({
        name: '  CODER  ',
        avatar: 'neon-fox',
        accentColor: '#34d399',
        cliProvider: 'codex',
        flags: '',
        role: 'Duplicate',
        scope: 'global',
      })
    ).rejects.toThrow(/handle @coder/i);

    const second = await store.createBot({
      name: '@revisor',
      avatar: 'neon-fox',
      accentColor: '#34d399',
      cliProvider: 'codex',
      flags: '',
      role: 'QA',
      scope: 'global',
    });

    await expect(
      store.updateBot({
        id: second.id,
        name: '@@coder',
      })
    ).rejects.toThrow(/handle @coder/i);

    // Updating the same bot without changing handle succeeds
    const renamedSame = await store.updateBot({
      id: first.id,
      name: '@coder',
      role: 'Senior Dev',
    });
    expect(renamedSame.role).toBe('Senior Dev');

    store.dispose();
  });

  it('blocks creating bots or switching providers to uninstalled CLIs (RF01)', async () => {
    const store = new BotStore(createContext(), createMockDiscovery(['claude']));

    await expect(
      store.createBot({
        name: '@devin-bot',
        avatar: 'astro-bot',
        accentColor: '#f59e0b',
        cliProvider: 'devin',
        flags: '',
        role: 'Autonomous',
        scope: 'workspace',
      })
    ).rejects.toThrow(/não está instalado|PATH/i);

    const claudeBot = await store.createBot({
      name: '@arquiteto',
      avatar: 'grok-orb',
      accentColor: '#38bdf8',
      cliProvider: 'claude',
      flags: '',
      role: 'Arch',
      scope: 'workspace',
    });

    await expect(
      store.updateBot({
        id: claudeBot.id,
        cliProvider: 'codex',
      })
    ).rejects.toThrow(/não está instalado|PATH/i);

    store.dispose();
  });

  it('gracefully preserves previously saved bots whose CLI later became unavailable', async () => {
    const context = createContext();

    // Initially codex is available when bot is created
    const initialStore = new BotStore(context, createMockDiscovery(['codex']));
    const saved = await initialStore.createBot({
      name: '@legacy',
      avatar: 'pixel-core',
      accentColor: '#6366f1',
      cliProvider: 'codex',
      flags: '--quiet',
      role: 'Legacy role',
      scope: 'workspace',
    });
    initialStore.dispose();

    // Later codex is uninstalled, only claude is available
    const reloadedStore = new BotStore(context, createMockDiscovery(['claude']));
    expect(reloadedStore.listBots()).toHaveLength(1);
    expect(reloadedStore.getBot(saved.id)?.cliProvider).toBe('codex');

    // Editing non-provider fields still works
    const edited = await reloadedStore.updateBot({
      id: saved.id,
      role: 'Updated role while CLI offline',
    });
    expect(edited.role).toBe('Updated role while CLI offline');
    expect(edited.cliProvider).toBe('codex');

    // Switching to an available CLI succeeds
    const migrated = await reloadedStore.updateBot({
      id: saved.id,
      cliProvider: 'claude',
    });
    expect(migrated.cliProvider).toBe('claude');

    reloadedStore.dispose();
  });
});
