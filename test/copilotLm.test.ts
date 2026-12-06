import { describe, expect, it, vi } from 'vitest';
import {
  CopilotLmSession,
  createSimpleCancellationTokenSource,
  extractModelFlag,
  type CopilotCancellationTokenLike,
  type CopilotLmAdapter,
  type CopilotLmModelLike,
  type CopilotMemoryReaderLike,
} from '../src/services/copilotLmSession';
import { HandoffEngine } from '../src/services/handoffEngine';
import { PtyManager, stripAnsi } from '../src/services/ptyManager';
import {
  DEFAULT_QUICK_ACTIONS,
  type BotConfig,
  type CliProviderInfo,
  type MemorySnapshot,
} from '../src/shared/types';

function createMockModel(
  id: string,
  family: string,
  responder: (
    messages: unknown[],
    token?: CopilotCancellationTokenLike
  ) => AsyncIterable<string> | Promise<AsyncIterable<string>>
): CopilotLmModelLike {
  return {
    id,
    name: `Copilot ${family}`,
    vendor: 'copilot',
    family,
    async sendRequest(messages, _options, token) {
      const iterable = await responder(messages, token);
      return { text: iterable };
    },
  };
}

function createMockAdapter(models: CopilotLmModelLike[]): {
  adapter: CopilotLmAdapter;
  sentRequests: Array<{ modelId: string; messages: unknown[] }>;
} {
  const sentRequests: Array<{ modelId: string; messages: unknown[] }> = [];
  const wrappedModels: CopilotLmModelLike[] = models.map((m) => ({
    ...m,
    async sendRequest(messages, options, token) {
      sentRequests.push({ modelId: m.id, messages: [...messages] });
      return m.sendRequest(messages, options, token);
    },
  }));

  const adapter: CopilotLmAdapter = {
    selectChatModels: vi.fn(async () => wrappedModels),
    createUserMessage: (content: string) => ({ role: 'user', content }),
    createAssistantMessage: (content: string) => ({ role: 'assistant', content }),
    createCancellationTokenSource: () => createSimpleCancellationTokenSource(),
    isLanguageModelError: (err: unknown) => {
      const obj = err as { name?: string; code?: string } | null;
      return obj?.name === 'LanguageModelError' || typeof obj?.code === 'string';
    },
    getLanguageModelErrorCode: (err: unknown) => (err as { code?: string } | null)?.code,
  };

  return { adapter, sentRequests };
}

function makeCopilotBot(overrides?: Partial<BotConfig>): BotConfig {
  return {
    id: 'bot-copilot',
    name: '@revisor',
    avatar: 'neon-fox',
    accentColor: '#34d399',
    cliProvider: 'copilot',
    flags: '--model claude-3.5-sonnet',
    role: 'Revisor QA objetivo',
    scope: 'workspace',
    ...overrides,
  };
}

function makeMemoryReader(contexto = 'Projeto Multi-CLI Bot Hub', log = ''): CopilotMemoryReaderLike {
  const snap: MemorySnapshot = {
    initialized: true,
    workspaceRoot: 'C:\\workspace',
    contextoGeral: contexto,
    handoffsLog: log,
    pendencias: '',
    gitExcluded: true,
    updatedAt: Date.now(),
  };
  return {
    readSnapshot: vi.fn(async () => snap),
    getSnapshot: () => snap,
  };
}

async function flush(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('copilotLmSession — flag parsing, commands, streaming, cancellation & errors', () => {
  it('extracts --model / -m startup flags cleanly', () => {
    expect(extractModelFlag('')).toBeUndefined();
    expect(extractModelFlag('--model gpt-4o')).toBe('gpt-4o');
    expect(extractModelFlag('--model="claude-3.5-sonnet" --verbose')).toBe('claude-3.5-sonnet');
    expect(extractModelFlag("-m 'o3-mini'")).toBe('o3-mini');
  });

  it('initializes with preferred --model flag, loads .memoria/ context, streams responses, and tracks busy state', async () => {
    const modelGpt = createMockModel('gpt-4o', 'gpt-4o', async function* () {
      yield 'Resposta GPT';
    });
    const modelClaude = createMockModel('claude-3.5-sonnet', 'claude-3.5-sonnet', async function* () {
      yield 'Linha 1\n';
      yield 'Linha 2';
    });

    const { adapter, sentRequests } = createMockAdapter([modelGpt, modelClaude]);
    const memory = makeMemoryReader('# Contexto Ativo\nArquitetura Side Bar', '[log] init');
    const busyStates: boolean[] = [];
    const modelChanges: Array<string | undefined> = [];

    const session = new CopilotLmSession({
      bot: makeCopilotBot({ flags: '--model claude-3.5-sonnet' }),
      memoryService: memory,
      adapter,
      onBusyChange: (busy) => busyStates.push(busy),
      onModelChange: (m) => modelChanges.push(m),
    });

    let output = '';
    session.onData((chunk) => {
      output += chunk;
    });

    await session.initialize();
    expect(session.getActiveModel()).toBe('claude-3.5-sonnet');
    expect(stripAnsi(output)).toContain('Extensão VS Code · vscode.lm');
    expect(stripAnsi(output)).toContain('copilot (ext) > ');

    await session.sendPrompt('Audite o módulo de handoff');

    expect(busyStates).toEqual([true, false]);
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].modelId).toBe('claude-3.5-sonnet');

    // Verify .memoria/ bootstrap context + role included in request preamble
    const preamble = (sentRequests[0].messages[0] as { content: string }).content;
    expect(preamble).toContain('Revisor QA objetivo');
    expect(preamble).toContain('Arquitetura Side Bar');
    expect(preamble).toContain('.memoria/contexto_geral.md');

    expect(stripAnsi(output)).toContain('Linha 1\r\nLinha 2');
    expect(modelChanges).toContain('claude-3.5-sonnet');

    session.kill();
  });

  it('supports interactive terminal editing (chars, Backspace, Enter), /model, /plan, Shift+Tab, and /clear', async () => {
    const model1 = createMockModel('gpt-4o', 'gpt-4o', async function* () {
      yield 'OK-GPT';
    });
    const model2 = createMockModel('o3-mini', 'o3-mini', async function* () {
      yield 'OK-O3';
    });

    const { adapter, sentRequests } = createMockAdapter([model1, model2]);
    const session = new CopilotLmSession({
      bot: makeCopilotBot({ flags: '' }),
      adapter,
    });

    let rawOutput = '';
    session.onData((chunk) => {
      rawOutput += chunk;
    });

    await session.initialize();
    expect(session.getActiveModel()).toBe('gpt-4o');

    // Type "/modelx" + Backspace + Enter -> lists models
    session.write('/modelx\x7f\r');
    await flush();
    expect(stripAnsi(rawOutput)).toContain('Modelos disponíveis no GitHub Copilot');
    expect(stripAnsi(rawOutput)).toContain('o3-mini');

    // Switch model by index: /model 2
    session.write('/model 2\r');
    await flush();
    expect(session.getActiveModel()).toBe('o3-mini');

    // Toggle plan mode via /plan and Shift+Tab (\x1b[Z)
    expect(session.isPlanMode()).toBe(false);
    session.write('/plan\r');
    await flush();
    expect(session.isPlanMode()).toBe(true);

    await session.sendPrompt('Planejar refatoração');
    const preambleWithPlan = (sentRequests[0].messages[0] as { content: string }).content;
    expect(preambleWithPlan).toContain('MODO DE PLANEJAMENTO');

    // Shift+Tab toggles plan mode back OFF
    session.write('\x1b[Z');
    await flush();
    expect(session.isPlanMode()).toBe(false);

    // /clear empties history so subsequent prompt does not carry previous turns
    session.write('/clear\r');
    await flush();
    await session.sendPrompt('Nova pergunta');
    expect(sentRequests[1].messages).toHaveLength(2); // preamble + current prompt only

    session.kill();
  });

  it('cancels in-flight generation on Ctrl+C (\\x03) via CancellationTokenSource', async () => {
    let releaseChunk!: () => void;
    let sawCancel = false;

    const slowModel = createMockModel('gpt-4o', 'gpt-4o', async function* (_msgs, token) {
      yield 'Parte 1... ';
      await new Promise<void>((resolve) => {
        releaseChunk = resolve;
        token?.onCancellationRequested(() => {
          sawCancel = true;
          resolve();
        });
      });
      if (!token?.isCancellationRequested) {
        yield 'NUNCA DEVE APARECER';
      }
    });

    const { adapter } = createMockAdapter([slowModel]);
    const session = new CopilotLmSession({
      bot: makeCopilotBot({ flags: '' }),
      adapter,
    });

    let output = '';
    session.onData((chunk) => {
      output += chunk;
    });

    await session.initialize();
    const pendingTurn = session.sendPrompt('Tarefa longa');
    await flush(20);

    // Press Ctrl+C while streaming
    session.write('\x03');
    releaseChunk();
    await pendingTurn;

    expect(sawCancel).toBe(true);
    expect(stripAnsi(output)).toContain('Parte 1...');
    expect(stripAnsi(output)).toContain('Geração cancelada pelo usuário');
    expect(stripAnsi(output)).not.toContain('NUNCA DEVE APARECER');

    session.kill();
  });

  it('formats LanguageModelError (NoPermissions / Quota / NotFound) cleanly inside terminal output', async () => {
    const authErrModel = createMockModel('gpt-4o', 'gpt-4o', async () => {
      throw Object.assign(new Error('User did not consent'), {
        name: 'LanguageModelError',
        code: 'NoPermissions',
      });
    });

    const { adapter } = createMockAdapter([authErrModel]);
    const session = new CopilotLmSession({
      bot: makeCopilotBot({ flags: '' }),
      adapter,
    });

    let output = '';
    session.onData((chunk) => {
      output += chunk;
    });

    await session.initialize();
    await session.sendPrompt('Oi');

    const clean = stripAnsi(output);
    expect(clean).toContain('[erro]');
    expect(clean).toContain('Permissão/autenticação necessária no GitHub Copilot');

    session.kill();
  });

  it('wires CopilotLmSession inside PtyManager and triggers HandoffEngine when Copilot outputs @bot directive', async () => {
    const copilotBot = makeCopilotBot({ id: 'bot-cop', name: '@revisor', flags: '' });
    const coderBot: BotConfig = {
      id: 'bot-coder',
      name: '@coder',
      avatar: 'cyber-visor',
      accentColor: '#a855f7',
      cliProvider: 'claude',
      flags: '',
      role: 'Coder',
      scope: 'workspace',
    };

    const copilotProvider: CliProviderInfo = {
      id: 'copilot',
      displayName: 'GitHub Copilot',
      description: 'Extensão VS Code',
      transport: 'vscode-lm',
      extensionId: 'github.copilot-chat',
      availableModels: ['gpt-4o'],
      binaryCandidates: [],
      available: true,
      resolvedPath: 'vscode://github.copilot-chat',
      defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
    };

    const claudeProvider: CliProviderInfo = {
      id: 'claude',
      displayName: 'Claude Code',
      description: 'Claude CLI',
      transport: 'pty',
      binaryCandidates: ['claude'],
      available: true,
      resolvedPath: 'C:\\bin\\claude.exe',
      spawnCommand: 'C:\\bin\\claude.exe',
      spawnBaseArgs: [],
      defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
    };

    const coderWrites: string[] = [];
    const fakeCoderPty = {
      pid: 3333,
      cols: 100,
      rows: 30,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: (d: string) => coderWrites.push(d),
      resize: () => undefined,
      kill: () => undefined,
    };

    const handoffModel = createMockModel('gpt-4o', 'gpt-4o', async function* () {
      yield 'Revisão concluída.\n@coder: Corrigir validação de token\n';
    });
    const { adapter } = createMockAdapter([handoffModel]);

    const bots = [copilotBot, coderBot];
    const ptyManager = new PtyManager({
      botStore: {
        listBots: () => bots,
        getBot: (id) => bots.find((b) => b.id === id),
      },
      cliDiscovery: {
        getProvider: (id) => (id === 'copilot' ? copilotProvider : claudeProvider),
        isProviderAvailable: () => true,
      },
      getWorkspaceRoot: () => process.cwd(),
      ptyLoader: () => ({
        ok: true,
        module: { spawn: () => fakeCoderPty },
        source: 'local',
        attempts: [],
      }),
      copilotLmAdapter: adapter,
      bootstrapDelayMs: -1,
      workingDebounceMs: 80,
      // Handoffs are delivered through sendPrompt, which waits for the target CLI to be ready;
      // the fake @coder PTY prints nothing, so use short readiness windows
      promptSilentStartMs: 20,
      promptReadyQuietMs: 20,
      promptSubmitDelayMs: 1,
      terminateTree: async () => undefined,
    });

    const logEntries: string[] = [];
    const handoffEngine = new HandoffEngine({
      botStore: {
        listBots: () => bots,
        getBot: (id) => bots.find((b) => b.id === id),
        getBotByHandle: (h) => bots.find((b) => b.name.toLowerCase() === h.toLowerCase()),
      },
      ptyManager,
      memoryService: {
        appendHandoffLog: async (entry) => {
          logEntries.push(entry);
          return makeMemoryReader().getSnapshot();
        },
      },
    });

    // Send prompt to stopped Copilot bot -> auto-starts CopilotLmSession, streams @coder directive -> HandoffEngine dispatches to @coder!
    const result = await ptyManager.sendPrompt(copilotBot.id, 'Revise o auth');
    expect(result.ok).toBe(true);
    expect(result.session?.activeModel).toBe('gpt-4o');

    await flush(250);

    expect(coderWrites.some((w) => w.includes('[Handoff de @revisor]'))).toBe(true);
    expect(coderWrites.some((w) => w.includes('Corrigir validação de token'))).toBe(true);
    expect(logEntries.some((l) => l.includes('@revisor -> @coder'))).toBe(true);

    handoffEngine.dispose();
    await ptyManager.disposeAll();
    ptyManager.dispose();
  });
});
