import { describe, expect, it, vi } from 'vitest';
import {
  HandoffEngine,
  TurnLockController,
  formatBotToBotMessage,
  formatHandoffLogEntry,
  formatLaconicHandoffCommand,
  parseHandoffDirectiveFromLine,
  sanitizeHandoffAction,
  type HandoffBotStoreLike,
  type HandoffMemoryServiceLike,
  type HandoffPtyManagerLike,
} from '../src/services/handoffEngine';
import { TypedEventEmitter } from '../src/services/vscodeBridge';
import type {
  BotConfig,
  BotSessionSnapshot,
  HandoffEvent,
  MemorySnapshot,
  TurnLockState,
} from '../src/shared/types';
import type { PtyDataEvent, PtyExitEvent } from '../src/services/ptyManager';

function makeBots(): BotConfig[] {
  return [
    {
      id: 'bot-arch',
      name: '@arquiteto',
      avatar: 'grok-orb',
      accentColor: '#38bdf8',
      cliProvider: 'claude',
      flags: '',
      role: 'Arquiteto',
      scope: 'workspace',
    },
    {
      id: 'bot-coder',
      name: '@coder',
      avatar: 'cyber-visor',
      accentColor: '#a855f7',
      cliProvider: 'codex',
      flags: '',
      role: 'Coder',
      scope: 'workspace',
    },
    {
      id: 'bot-rev',
      name: '@revisor',
      avatar: 'neon-fox',
      accentColor: '#34d399',
      cliProvider: 'copilot',
      flags: '',
      role: 'Revisor',
      scope: 'workspace',
    },
  ];
}

function createHarness(options?: {
  runningBotIds?: string[];
  autoStartSucceeds?: boolean;
  maxChainedHandoffs?: number;
  autoDetectInPty?: boolean;
  dedupeWindowMs?: number;
  now?: () => number;
}) {
  const bots = makeBots();
  const running = new Set<string>(options?.runningBotIds ?? bots.map((b) => b.id));
  const dataEmitter = new TypedEventEmitter<PtyDataEvent>();
  const exitEmitter = new TypedEventEmitter<PtyExitEvent>();

  const writes: Array<{ botId: string; data: string }> = [];
  const handoffStates: Array<{
    fromBotId: string;
    toBotId: string;
    toBotName: string;
  }> = [];
  const logEntries: string[] = [];

  const botStore: HandoffBotStoreLike = {
    listBots: () => bots,
    getBot: (id) => bots.find((b) => b.id === id),
    getBotByHandle: (handle) => {
      const normalized = handle.trim().startsWith('@')
        ? handle.trim().toLowerCase()
        : `@${handle.trim().toLowerCase()}`;
      return bots.find((b) => b.name.toLowerCase() === normalized);
    },
  };

  const startBot = vi.fn(async (botId: string): Promise<BotSessionSnapshot> => {
      const config = bots.find((b) => b.id === botId)!;
      if (options?.autoStartSucceeds === false) {
        return {
          config,
          state: 'error',
          lastActivityAt: Date.now(),
          errorMessage: 'CLI indisponível',
          cliAvailable: false,
        };
      }
      running.add(botId);
      return {
        config,
        state: 'idle',
        pid: 1234,
        lastActivityAt: Date.now(),
        cliAvailable: true,
      };
    });

  const ptyManager: HandoffPtyManagerLike & { startBot: typeof startBot } = {
    onPtyData: dataEmitter.event,
    onPtyExit: exitEmitter.event,
    isRunning: (botId) => running.has(botId),
    startBot,
    // Mirrors PtyManager.sendPrompt: auto-starts a stopped bot, then delivers the line
    sendPrompt: vi.fn(async (botId: string, prompt: string) => {
      if (!running.has(botId)) {
        const started = await startBot(botId);
        if (started.state === 'error') {
          return { ok: false, session: started, error: started.errorMessage };
        }
      }
      writes.push({ botId, data: prompt });
      return { ok: true };
    }),
    triggerHandoffState: vi.fn((fromBotId: string, toBotId: string, toBotName: string) => {
      handoffStates.push({ fromBotId, toBotId, toBotName });
    }),
  };

  const memoryService: HandoffMemoryServiceLike = {
    appendHandoffLog: vi.fn(async (entry: string): Promise<MemorySnapshot> => {
      logEntries.push(entry);
      return {
        initialized: true,
        contextoGeral: '',
        handoffsLog: logEntries.join('\n'),
        pendencias: '',
        gitExcluded: true,
        updatedAt: Date.now(),
      };
    }),
  };

  const engine = new HandoffEngine({
    botStore,
    ptyManager,
    memoryService,
    initialConfig: {
      maxChainedHandoffs: options?.maxChainedHandoffs,
      autoDetectInPty: options?.autoDetectInPty,
    },
    dedupeWindowMs: options?.dedupeWindowMs,
    now: options?.now,
    // Claude bots talk through the hub MCP server; the others answer with HANDOFF lines
    getReplyChannel: (bot) => (bot.cliProvider === 'claude' ? 'mcp' : 'text'),
  });

  return {
    engine,
    bots,
    running,
    dataEmitter,
    exitEmitter,
    writes,
    handoffStates,
    logEntries,
    ptyManager,
    memoryService,
  };
}

async function flushAsyncQueue(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

describe('handoffEngine — laconic formatting & PTY directive parser', () => {
  it('formats strictly laconic 1-line handoff command without chitchat or newlines', () => {
    const command = formatLaconicHandoffCommand(
      '@arquiteto',
      '  \x1b[36mImplementar\x1b[0m\n  endpoint /health...  '
    );

    expect(command).not.toContain('\n');
    expect(command).not.toContain('\r');
    expect(command).toBe(
      '[Handoff de @arquiteto] Leia .memoria/handoffs.log e execute: Implementar endpoint /health. Atualize .memoria/handoffs.log ao concluir, sem verbosidade.'
    );
  });

  it('truncates excessively long actions cleanly', () => {
    const longAction = 'A'.repeat(350);
    const sanitized = sanitizeHandoffAction(longAction);
    expect(sanitized.length).toBeLessThanOrEqual(280);
    expect(sanitized.endsWith('...')).toBe(true);
  });

  it('formats compact log entries including blocked flag when Turn Lock triggers', () => {
    const line = formatHandoffLogEntry({
      timestamp: Date.UTC(2026, 0, 2, 3, 4, 5),
      fromBotName: '@arquiteto',
      toBotName: '@coder',
      action: 'Criar rota de login',
      source: 'auto',
      chainDepth: 2,
      blockedByTurnLock: true,
    });

    expect(line).toBe(
      '[2026-01-02T03:04:05.000Z] @arquiteto -> @coder (source=auto, turno=2, BLOQUEADO) | Criar rota de login'
    );
  });

  it('detects ANSI-colored bot-to-bot handoff directives while ignoring self-mentions, echoes, and prose', () => {
    const known = ['@arquiteto', '@coder', '@revisor'];

    // ANSI-colored direct mention
    expect(
      parseHandoffDirectiveFromLine(
        '\x1b[1;36m@coder\x1b[0m: implementar validação JWT',
        known,
        '@arquiteto'
      )
    ).toEqual({
      toBotHandle: '@coder',
      action: 'implementar validação JWT',
    });

    // Explicit HANDOFF keyword with ANSI
    expect(
      parseHandoffDirectiveFromLine(
        'Concluído. \x1b[33mHANDOFF @revisor:\x1b[0m auditar testes unitários',
        known,
        '@coder'
      )
    ).toEqual({
      toBotHandle: '@revisor',
      action: 'auditar testes unitários',
    });

    // Prompt bullet prefix
    expect(
      parseHandoffDirectiveFromLine('> @coder refatorar parser', known, '@arquiteto')
    ).toEqual({
      toBotHandle: '@coder',
      action: 'refatorar parser',
    });

    // Self-mention rejected
    expect(
      parseHandoffDirectiveFromLine('@arquiteto revisar plano', known, '@arquiteto')
    ).toBeUndefined();

    // Unknown bot handle rejected
    expect(
      parseHandoffDirectiveFromLine('@desconhecido fazer algo', known, '@arquiteto')
    ).toBeUndefined();

    // Echoed handoff command rejected
    expect(
      parseHandoffDirectiveFromLine(
        '[Handoff de @arquiteto] Leia .memoria/handoffs.log e execute: testar',
        known,
        '@coder'
      )
    ).toBeUndefined();

    // Bootstrap prompt rejected
    expect(
      parseHandoffDirectiveFromLine(
        '[@coder] Leia .memoria/contexto_geral.md antes de agir',
        known,
        '@coder'
      )
    ).toBeUndefined();

    // Regular prose mentioning @coder mid-sentence without HANDOFF rejected
    expect(
      parseHandoffDirectiveFromLine(
        'Conversei com @coder sobre a arquitetura ontem.',
        known,
        '@arquiteto'
      )
    ).toBeUndefined();
  });
});

describe('handoffEngine — Turn Lock (Trava de Turnos) & PTY integration', () => {
  it('enforces default hard cap of 2 chained auto-handoffs and blocks the 3rd', async () => {
    const controller = new TurnLockController();
    expect(controller.getState()).toMatchObject({
      chainDepth: 0,
      maxChainedHandoffs: 2,
      locked: false,
    });

    expect(controller.evaluate('auto')).toEqual({ allowed: true, nextChainDepth: 1 });
    controller.recordDispatched('auto');
    expect(controller.evaluate('auto')).toEqual({ allowed: true, nextChainDepth: 2 });
    controller.recordDispatched('auto');
    expect(controller.evaluate('auto')).toEqual({ allowed: false, nextChainDepth: 2 });

    // User dispatch resets to 0
    expect(controller.evaluate('user')).toEqual({ allowed: true, nextChainDepth: 0 });
    expect(controller.recordDispatched('user')).toMatchObject({
      chainDepth: 0,
      locked: false,
    });
  });

  it('blocks the 3rd chained bot-to-bot handoff, records pending event, and allows user approve or reset', async () => {
    const h = createHarness({ maxChainedHandoffs: 2 });
    const receivedEvents: Array<{ event: HandoffEvent; turnLock: TurnLockState }> = [];
    const sub = h.engine.onHandoffEvent((payload) => receivedEvents.push(payload));

    // 1st auto handoff: @arquiteto -> @coder (depth 1)
    const r1 = await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotHandle: '@coder',
      action: 'Implementar serviço de cache',
      source: 'auto',
    });
    expect(r1.ok).toBe(true);
    expect(r1.event?.chainDepth).toBe(1);
    expect(r1.turnLock.locked).toBe(false);

    // 2nd auto handoff: @coder -> @revisor (depth 2)
    const r2 = await h.engine.dispatchHandoff({
      fromBotId: 'bot-coder',
      toBotHandle: '@revisor',
      action: 'Revisar cache implementado',
      source: 'auto',
    });
    expect(r2.ok).toBe(true);
    expect(r2.event?.chainDepth).toBe(2);
    expect(r2.turnLock.locked).toBe(false);

    // 3rd auto handoff: @revisor -> @coder -> MUST BE BLOCKED BY TURN LOCK!
    const r3 = await h.engine.dispatchHandoff({
      fromBotId: 'bot-rev',
      toBotHandle: '@coder',
      action: 'Corrigir edge case de TTL',
      source: 'auto',
    });
    expect(r3.ok).toBe(false);
    expect(r3.event?.blockedByTurnLock).toBe(true);
    expect(r3.turnLock.locked).toBe(true);
    expect(r3.turnLock.pendingHandoff?.action).toBe('Corrigir edge case de TTL');
    expect(h.writes).toHaveLength(2); // 3rd handoff was NOT written to PTY
    expect(h.logEntries).toHaveLength(3); // Blocked attempt IS logged
    expect(h.logEntries[2]).toContain('BLOQUEADO');

    // User approves the pending handoff -> unlocks, resets chainDepth to 0, writes to target PTY
    const approved = await h.engine.approvePendingHandoff();
    expect(approved.ok).toBe(true);
    expect(approved.event?.blockedByTurnLock).toBe(false);
    expect(approved.event?.source).toBe('user');
    expect(approved.turnLock.locked).toBe(false);
    expect(approved.turnLock.chainDepth).toBe(0);
    expect(approved.turnLock.pendingHandoff).toBeUndefined();
    expect(h.writes).toHaveLength(3);
    expect(h.writes[2].botId).toBe('bot-coder');
    expect(h.writes[2].data).toContain('Corrigir edge case de TTL');

    // Trigger lock again then verify resetTurnLock()
    await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotHandle: '@coder',
      action: 'Passo 1',
      source: 'auto',
    });
    await h.engine.dispatchHandoff({
      fromBotId: 'bot-coder',
      toBotHandle: '@revisor',
      action: 'Passo 2',
      source: 'auto',
    });
    const blockedAgain = await h.engine.dispatchHandoff({
      fromBotId: 'bot-rev',
      toBotHandle: '@arquiteto',
      action: 'Passo 3',
      source: 'auto',
    });
    expect(blockedAgain.turnLock.locked).toBe(true);

    const resetState = h.engine.resetTurnLock();
    expect(resetState.locked).toBe(false);
    expect(resetState.chainDepth).toBe(0);
    expect(resetState.pendingHandoff).toBeUndefined();
    expect(receivedEvents.length).toBeGreaterThanOrEqual(4);

    sub.dispose();
    h.engine.dispose();
  });

  it('auto-detects handoffs from ANSI PTY stream, suppresses duplicates in cooldown, and blocks self-handoff', async () => {
    let clock = 10_000;
    const h = createHarness({ dedupeWindowMs: 5000, now: () => clock });

    // Split across two chunks with ANSI escapes
    h.dataEmitter.fire({ botId: 'bot-arch', data: '\x1b[35m@coder\x1b[0m: criar ' });
    h.dataEmitter.fire({ botId: 'bot-arch', data: 'endpoint /metrics\r\n' });
    await flushAsyncQueue();

    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].botId).toBe('bot-coder');
    expect(h.writes[0].data).toContain('[Handoff de @arquiteto]');
    expect(h.writes[0].data).toContain('criar endpoint /metrics');
    expect(h.handoffStates).toEqual([
      { fromBotId: 'bot-arch', toBotId: 'bot-coder', toBotName: '@coder' },
    ]);

    // Exact duplicate within cooldown (2s later) MUST be suppressed
    clock += 2000;
    h.dataEmitter.fire({ botId: 'bot-arch', data: '@coder: criar endpoint /metrics\n' });
    await flushAsyncQueue();
    expect(h.writes).toHaveLength(1);

    // Self-mention in PTY output MUST be suppressed
    h.dataEmitter.fire({ botId: 'bot-arch', data: '@arquiteto: revisar tudo\n' });
    await flushAsyncQueue();
    expect(h.writes).toHaveLength(1);

    // Explicit self-dispatch also rejected
    const selfDispatch = await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotId: 'bot-arch',
      action: 'Loop infinito',
      source: 'user',
    });
    expect(selfDispatch.ok).toBe(false);
    expect(selfDispatch.error).toMatch(/Auto-handoff bloqueado/i);

    // After cooldown expires (> 5000ms), same directive is allowed again
    clock += 6000;
    h.dataEmitter.fire({ botId: 'bot-arch', data: '@coder: criar endpoint /metrics\n' });
    await flushAsyncQueue();
    expect(h.writes).toHaveLength(2);

    h.engine.dispose();
  });

  it('auto-starts stopped target bot and respects autoDetectInPty=false', async () => {
    const h = createHarness({
      runningBotIds: ['bot-arch'],
      autoDetectInPty: false,
    });

    // PTY detection disabled -> does not trigger
    h.dataEmitter.fire({ botId: 'bot-arch', data: '@coder: fazer algo\n' });
    await flushAsyncQueue();
    expect(h.writes).toHaveLength(0);

    // Manual dispatch auto-starts stopped @coder
    const res = await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotHandle: '@coder',
      action: 'Iniciar e codificar módulo X',
      source: 'user',
    });

    expect(res.ok).toBe(true);
    expect(h.ptyManager.startBot).toHaveBeenCalledWith('bot-coder');
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].botId).toBe('bot-coder');

    h.engine.dispose();
  });
});

describe('handoffEngine — hub MCP messages (send_to_bot)', () => {
  it('formats bot-to-bot messages with the reply channel the receiver can use', () => {
    expect(formatBotToBotMessage('@bot1', 'Revise o auth', 'mcp')).toBe(
      '[Handoff de @bot1] Revise o auth. Para responder, use a ferramenta send_to_bot do servidor MCP bothub com to="@bot1".'
    );
    expect(formatBotToBotMessage('@bot1', 'Revise o auth', 'text')).toContain(
      'escreva uma linha começando com "HANDOFF @bot1: "'
    );
  });

  it('delivers mcp messages through sendPrompt with reply hints, longer limits and Turn Lock accounting', async () => {
    const h = createHarness({ runningBotIds: ['bot-arch'] });
    const longMessage = 'Contexto detalhado. '.repeat(40).trim(); // > 280 chars, < 2000

    // Claude (@arquiteto) -> Copilot (@revisor), which is stopped and gets auto-started
    const r1 = await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotHandle: '@revisor',
      action: longMessage,
      source: 'mcp',
    });
    expect(r1.ok).toBe(true);
    expect(r1.event?.source).toBe('mcp');
    expect(r1.event?.chainDepth).toBe(1);
    expect(h.ptyManager.startBot).toHaveBeenCalledWith('bot-rev');
    expect(h.writes[0]).toEqual({
      botId: 'bot-rev',
      data: formatBotToBotMessage('@arquiteto', longMessage.replace(/\.$/, ''), 'text'),
    });
    expect(h.logEntries[0]).toContain('@arquiteto -> @revisor (source=mcp, turno=1)');

    // Copilot answers back -> Claude receives the MCP reply hint
    const r2 = await h.engine.dispatchHandoff({
      fromBotId: 'bot-rev',
      toBotHandle: '@arquiteto',
      action: 'Feito',
      source: 'auto',
    });
    expect(r2.ok).toBe(true);
    expect(h.writes[1].data).toContain('send_to_bot do servidor MCP bothub com to="@revisor"');

    // 3rd automated hop is blocked by the Turn Lock...
    const r3 = await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotHandle: '@revisor',
      action: 'Mais uma rodada',
      source: 'mcp',
    });
    expect(r3.ok).toBe(false);
    expect(r3.turnLock.locked).toBe(true);
    expect(h.writes).toHaveLength(2);

    // ...and a new human chat turn does not silently drop the pending (blocked) handoff
    expect(h.engine.noteUserTurn().locked).toBe(true);
    h.engine.resetTurnLock();

    // Once nothing is pending, a user turn restarts the automated chain
    await h.engine.dispatchHandoff({ fromBotId: 'bot-arch', toBotHandle: '@revisor', action: 'Rodada A', source: 'mcp' });
    expect(h.engine.getTurnLockState().chainDepth).toBe(1);
    expect(h.engine.noteUserTurn()).toMatchObject({ chainDepth: 0, locked: false });

    h.engine.dispose();
  });

  it('reports delivery failures instead of recording a dispatched handoff', async () => {
    const h = createHarness({ runningBotIds: ['bot-arch'], autoStartSucceeds: false });
    const res = await h.engine.dispatchHandoff({
      fromBotId: 'bot-arch',
      toBotHandle: '@coder',
      action: 'Codificar módulo X',
      source: 'mcp',
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('CLI indisponível');
    expect(res.turnLock.chainDepth).toBe(0);
    expect(h.logEntries).toHaveLength(0);
    h.engine.dispose();
  });

  it('detects directives behind Claude\'s "●" marker and Copilot Markdown emphasis', () => {
    const handles = ['@arquiteto', '@coder'];
    expect(parseHandoffDirectiveFromLine('● HANDOFF @coder: criar endpoint', handles, '@arquiteto')).toEqual({
      toBotHandle: '@coder',
      action: 'criar endpoint',
    });
    expect(parseHandoffDirectiveFromLine('**HANDOFF @coder:** criar endpoint', handles, '@arquiteto')).toEqual({
      toBotHandle: '@coder',
      action: 'criar endpoint',
    });
    expect(parseHandoffDirectiveFromLine('`@coder criar endpoint`', handles, '@arquiteto')).toEqual({
      toBotHandle: '@coder',
      action: 'criar endpoint',
    });
  });
});
