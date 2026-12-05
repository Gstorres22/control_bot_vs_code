import {
  BOOTSTRAP_MEMORY_DIRECTIVE,
  DEFAULT_HANDOFF_CONFIG,
  DEFAULT_QUICK_ACTIONS,
  type BotConfig,
  type BotRuntimeState,
  type BotSessionSnapshot,
  type CliProviderId,
  type CliProviderInfo,
  type ExtToWebviewMessage,
  type HandoffEvent,
  type HubStateSnapshot,
  type MemoryFileName,
  type WebviewToExtMessage,
} from '@shared/types';

interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
  getState<T = unknown>(): T | undefined;
  setState<T = unknown>(state: T): T;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeWebviewApi;
    __BOT_HUB_PREVIEW__?: PreviewControlBridge;
  }
}

export interface PreviewControlBridge {
  triggerHandoffDemo: () => void;
  triggerTurnLockDemo: () => void;
  cycleBotState: (botId: string) => void;
  toggleProviderAvailability: (providerId: CliProviderId) => void;
}

type MessageListener = (message: ExtToWebviewMessage) => void;

const listeners = new Set<MessageListener>();

let vsCodeApi: VsCodeWebviewApi | null = null;
let initializedBridge = false;

function ensureBridge(): void {
  if (initializedBridge) {
    return;
  }
  initializedBridge = true;

  if (typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function') {
    vsCodeApi = window.acquireVsCodeApi();
    window.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as ExtToWebviewMessage | undefined;
      if (data && typeof data === 'object' && 'type' in data) {
        emitToWebview(data);
      }
    });
  } else {
    initStandaloneMockHost();
  }
}

function emitToWebview(message: ExtToWebviewMessage): void {
  listeners.forEach((listener) => {
    try {
      listener(message);
    } catch (err) {
      console.error('[Multi-CLI Bot Hub] Webview message listener error:', err);
    }
  });
}

export function isStandalonePreview(): boolean {
  ensureBridge();
  return vsCodeApi === null;
}

export function postMessage(message: WebviewToExtMessage): void {
  ensureBridge();
  if (vsCodeApi) {
    vsCodeApi.postMessage(message);
    return;
  }
  handleMockMessage(message);
}

export function subscribeMessages(listener: MessageListener): () => void {
  ensureBridge();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPersistedState<T>(): T | undefined {
  ensureBridge();
  if (vsCodeApi) {
    return vsCodeApi.getState<T>();
  }
  try {
    const raw = window.localStorage.getItem('multi-cli-bot-hub:ui-state');
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

export function setPersistedState<T>(state: T): void {
  ensureBridge();
  if (vsCodeApi) {
    vsCodeApi.setState(state);
    return;
  }
  try {
    window.localStorage.setItem('multi-cli-bot-hub:ui-state', JSON.stringify(state));
  } catch {
    // Ignore storage quota / privacy mode errors in standalone preview
  }
}

/* ==========================================================================
   Standalone Interactive Mock Extension Host (Browser Preview & QA Mode)
   ========================================================================== */

interface MockState {
  hub: HubStateSnapshot;
  lineBuffers: Record<string, string>;
  handoffTimers: Record<string, number>;
  nextPid: number;
  initializedOutput: boolean;
}

let mock: MockState | null = null;

function createInitialMockProviders(): CliProviderInfo[] {
  const quickActions = DEFAULT_QUICK_ACTIONS.map((a) => ({ ...a }));
  return [
    {
      id: 'claude',
      displayName: 'Claude Code',
      description: 'Anthropic Claude Code CLI nativo no terminal',
      binaryCandidates: ['claude'],
      available: true,
      resolvedPath: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
      spawnCommand: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
      version: '1.0.32 (Claude Code)',
      defaultQuickActions: quickActions,
    },
    {
      id: 'codex',
      displayName: 'OpenAI Codex',
      description: 'OpenAI Codex CLI interativo com edição e diffs',
      binaryCandidates: ['codex'],
      available: true,
      resolvedPath: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd',
      spawnCommand: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd',
      version: '0.18.0',
      defaultQuickActions: quickActions,
    },
    {
      id: 'copilot',
      displayName: 'GitHub Copilot CLI',
      description: 'GitHub Copilot CLI via binário direto ou extensão gh copilot',
      binaryCandidates: ['copilot', 'gh copilot'],
      available: true,
      resolvedPath: 'C:\\Program Files\\GitHub CLI\\gh.exe',
      spawnCommand: 'C:\\Program Files\\GitHub CLI\\gh.exe',
      spawnBaseArgs: ['copilot'],
      version: 'gh copilot 1.1.4',
      defaultQuickActions: quickActions,
    },
    {
      id: 'antigravity',
      displayName: 'Antigravity CLI',
      description: 'Google Antigravity CLI (antigravity / agy)',
      binaryCandidates: ['antigravity', 'agy'],
      available: false,
      defaultQuickActions: quickActions,
    },
    {
      id: 'devin',
      displayName: 'Devin CLI',
      description: 'Cognition Devin CLI autônomo',
      binaryCandidates: ['devin'],
      available: false,
      defaultQuickActions: quickActions,
    },
  ];
}

function createInitialMockSessions(): BotSessionSnapshot[] {
  const now = Date.now();
  return [
    {
      config: {
        id: 'bot-arquiteto',
        name: '@arquiteto',
        avatar: 'grok-orb',
        accentColor: '#38bdf8',
        cliProvider: 'claude',
        flags: '--model sonnet',
        role: 'Arquiteto de sistemas: define contratos, revisa arquitetura e delega tarefas curtas.',
        scope: 'workspace',
      },
      state: 'working',
      pid: 18420,
      lastActivityAt: now - 800,
      cliAvailable: true,
    },
    {
      config: {
        id: 'bot-coder',
        name: '@coder',
        avatar: 'cyber-visor',
        accentColor: '#a855f7',
        cliProvider: 'codex',
        flags: '--approval-mode suggest',
        role: 'Engenheiro de implementação: escreve código limpo, tipado e enxuto.',
        scope: 'workspace',
      },
      state: 'waiting_input',
      pid: 18512,
      lastActivityAt: now - 4200,
      waitingReason: 'Apply patch to src/services/handoffEngine.ts? [y/n]',
      cliAvailable: true,
    },
    {
      config: {
        id: 'bot-revisor',
        name: '@revisor',
        avatar: 'neon-fox',
        accentColor: '#34d399',
        cliProvider: 'copilot',
        flags: '--explain',
        role: 'Revisor QA e segurança: audita diffs, testes Vitest e cleanup de processos.',
        scope: 'workspace',
      },
      state: 'idle',
      pid: 18604,
      lastActivityAt: now - 18000,
      cliAvailable: true,
    },
  ];
}

function formatTimeStamp(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatAnsiBox(
  borderColorCode: string,
  titlePlain: string,
  titleAnsi: string,
  subtitlePlain?: string,
  subtitleAnsi?: string,
): string[] {
  const innerWidth = 38;
  const bar = '─'.repeat(innerWidth + 2);
  const padLine = (plain: string, ansi: string) => {
    const pad = Math.max(0, innerWidth - plain.length);
    return `\x1b[${borderColorCode}m│\x1b[0m ${ansi}${' '.repeat(pad)} \x1b[${borderColorCode}m│\x1b[0m`;
  };
  const lines = [
    `\x1b[${borderColorCode}m╭${bar}╮\x1b[0m`,
    padLine(titlePlain, titleAnsi),
  ];
  if (subtitlePlain && subtitleAnsi) {
    lines.push(padLine(subtitlePlain, subtitleAnsi));
  }
  lines.push(`\x1b[${borderColorCode}m╰${bar}╯\x1b[0m`);
  return lines;
}

function buildInitialAnsiBanner(session: BotSessionSnapshot): string {
  const { config } = session;
  if (config.id === 'bot-arquiteto') {
    const box = formatAnsiBox(
      '38;5;39',
      'Claude Code v1.0.32 · @arquiteto',
      '\x1b[1;37mClaude Code v1.0.32\x1b[0m \x1b[90m·\x1b[0m \x1b[36m@arquiteto\x1b[0m',
      'flags: --model sonnet',
      '\x1b[90mflags: --model sonnet\x1b[0m',
    );
    return [
      ...box,
      '\x1b[90m[bootstrap] .memoria/ carregada\x1b[0m',
      '',
      '\x1b[32m✓\x1b[0m Lido \x1b[36m.memoria/contexto_geral.md\x1b[0m',
      '\x1b[32m✓\x1b[0m Validado \x1b[36msrc/shared/types.ts\x1b[0m',
      '\x1b[38;5;39m⠋\x1b[0m Auditando Trava de Turnos (2/2)...',
      '\x1b[90m  ↳ Dica: "@coder revisar handoff"\x1b[0m',
      '',
      '\x1b[1;36mclaude ❯\x1b[0m ',
    ].join('\r\n');
  }

  if (config.id === 'bot-coder') {
    const box = formatAnsiBox(
      '38;5;141',
      'OpenAI Codex v0.18.0 · @coder',
      '\x1b[1;37mOpenAI Codex v0.18.0\x1b[0m \x1b[90m·\x1b[0m \x1b[35m@coder\x1b[0m',
      'flags: --approval-mode suggest',
      '\x1b[90mflags: --approval-mode suggest\x1b[0m',
    );
    return [
      ...box,
      '\x1b[90m[bootstrap] .memoria/ carregada\x1b[0m',
      '',
      '\x1b[1mDiff em \x1b[36mhandoffEngine.ts\x1b[0m:',
      '\x1b[31m- if (depth > maxChainedHandoffs) {\x1b[0m',
      '\x1b[32m+ if (depth >= maxChainedHandoffs) {\x1b[0m',
      '\x1b[32m+   return this.blockByTurnLock();\x1b[0m',
      '\x1b[32m+ }\x1b[0m',
      '',
      '\x1b[1;33m? Apply patch? [y/n] › \x1b[0m',
    ].join('\r\n');
  }

  const label = config.name.slice(0, 16);
  const box = formatAnsiBox(
    '38;5;48',
    `GitHub Copilot CLI · ${label}`,
    `\x1b[1;37mGitHub Copilot CLI\x1b[0m \x1b[90m·\x1b[0m \x1b[32m${label}\x1b[0m`,
    'via gh copilot (--explain)',
    '\x1b[90mvia gh copilot (--explain)\x1b[0m',
  );
  return [
    ...box,
    '\x1b[90m[bootstrap] .memoria/ carregada\x1b[0m',
    '',
    '\x1b[32m✓\x1b[0m \x1b[36m.git/info/exclude\x1b[0m protege .memoria/',
    '\x1b[32m✓\x1b[0m \x1b[36mnode-pty\x1b[0m externalizado no esbuild',
    '\x1b[90mAguardando próximo handoff...\x1b[0m',
    '',
    '\x1b[1;32mcopilot ❯\x1b[0m ',
  ].join('\r\n');
}

function getPromptForBot(bot: BotConfig): string {
  switch (bot.cliProvider) {
    case 'claude':
      return '\x1b[1;36mclaude ❯\x1b[0m ';
    case 'codex':
      return '\x1b[1;35mcodex ❯\x1b[0m ';
    case 'copilot':
      return '\x1b[1;32mcopilot ❯\x1b[0m ';
    case 'antigravity':
      return '\x1b[1;34magy ❯\x1b[0m ';
    case 'devin':
      return '\x1b[1;35mdevin ❯\x1b[0m ';
  }
}

function initStandaloneMockHost(): void {
  const now = Date.now();
  const providers = createInitialMockProviders();
  const sessions = createInitialMockSessions();

  const initialHandoff: HandoffEvent = {
    id: 'ho-init-1',
    timestamp: now - 95000,
    fromBotId: 'bot-arquiteto',
    fromBotName: '@arquiteto',
    toBotId: 'bot-coder',
    toBotName: '@coder',
    action: 'Corrigir condição >= na Trava de Turnos em handoffEngine.ts',
    command:
      '[Handoff de @arquiteto] Leia .memoria/handoffs.log e execute: Corrigir condição >= na Trava de Turnos em handoffEngine.ts. Atualize .memoria/handoffs.log ao concluir, sem verbosidade.',
    source: 'user',
    chainDepth: 0,
    blockedByTurnLock: false,
  };

  mock = {
    hub: {
      workspaceName: 'control_bot_vs_code',
      workspaceRoot: 'G:\\Meu Drive\\03.git_desktop\\control_bot_vs_code',
      providers,
      sessions,
      handoffConfig: { ...DEFAULT_HANDOFF_CONFIG },
      turnLock: {
        chainDepth: 0,
        maxChainedHandoffs: DEFAULT_HANDOFF_CONFIG.maxChainedHandoffs,
        locked: false,
      },
      recentHandoffs: [initialHandoff],
      memory: {
        initialized: true,
        workspaceRoot: 'G:\\Meu Drive\\03.git_desktop\\control_bot_vs_code',
        gitExcluded: true,
        updatedAt: now - 45000,
        contextoGeral: [
          '# Contexto Geral — Multi-CLI Bot Hub',
          '',
          '## Arquitetura Ativa',
          '- Extension Host em TypeScript + esbuild (`node-pty` externalizado).',
          '- Webview React + Vite + `@xterm/xterm` nativo (sem parsing de chat).',
          '- Memória local em `.memoria/` protegida via `.git/info/exclude`.',
          '',
          '## Regras de Colaboração',
          '- Ler este arquivo antes de agir.',
          '- Registrar conclusões concisas em `.memoria/handoffs.log`.',
          '- Respeitar Trava de Turnos (máx. 2 handoffs automáticos encadeados).',
        ].join('\n'),
        handoffsLog: [
          '# Handoffs Log (Mais recentes abaixo)',
          `[${formatTimeStamp(now - 180000)}] @usuario -> @arquiteto: Validar contrato src/shared/types.ts (OK)`,
          `[${formatTimeStamp(now - 95000)}] @arquiteto -> @coder: Corrigir condição >= na Trava de Turnos em handoffEngine.ts`,
        ].join('\n'),
        pendencias: [
          '# Pendências',
          '',
          '- [x] Auto-discovery de CLIs no PATH (Windows + POSIX)',
          '- [x] Avatares Grok Bot reativos a idle / working / waiting_input / handoff',
          '- [ ] Aprovar patch de `@coder` em `src/services/handoffEngine.ts`',
          '- [ ] Executar suíte Vitest completa após build',
        ].join('\n'),
      },
    },
    lineBuffers: {},
    handoffTimers: {},
    nextPid: 19000,
    initializedOutput: false,
  };

  window.__BOT_HUB_PREVIEW__ = {
    triggerHandoffDemo: () => triggerPreviewHandoffDemo(),
    triggerTurnLockDemo: () => triggerPreviewTurnLockDemo(),
    cycleBotState: (botId: string) => cyclePreviewBotState(botId),
    toggleProviderAvailability: (providerId: CliProviderId) =>
      togglePreviewProviderAvailability(providerId),
  };
}

function normalizeHandle(raw: string): string {
  const cleaned = raw.trim().replace(/^@+/, '').replace(/\s+/g, '-').toLowerCase();
  return `@${cleaned || 'bot'}`;
}

function emitSessionUpdate(session: BotSessionSnapshot): void {
  emitToWebview({ type: 'bot:sessionUpdate', session: { ...session, config: { ...session.config } } });
}

function setMockBotState(
  botId: string,
  state: BotRuntimeState,
  extras?: Partial<Pick<BotSessionSnapshot, 'handoffTargetId' | 'handoffTargetName' | 'waitingReason' | 'errorMessage' | 'pid'>>,
): BotSessionSnapshot | undefined {
  if (!mock) {
    return undefined;
  }
  const session = mock.hub.sessions.find((s) => s.config.id === botId);
  if (!session) {
    return undefined;
  }
  session.state = state;
  session.lastActivityAt = Date.now();
  session.handoffTargetId = extras?.handoffTargetId;
  session.handoffTargetName = extras?.handoffTargetName;
  session.waitingReason = extras?.waitingReason;
  session.errorMessage = extras?.errorMessage;
  if (extras && 'pid' in extras) {
    session.pid = extras.pid;
  }
  emitSessionUpdate(session);
  return session;
}

function dispatchMockHandoff(params: {
  fromBotId?: string;
  toBotId?: string;
  toBotHandle?: string;
  action: string;
  source: 'user' | 'auto';
}): void {
  if (!mock) {
    return;
  }
  const action = params.action.trim();
  if (!action) {
    return;
  }

  const target = mock.hub.sessions.find(
    (s) =>
      (params.toBotId && s.config.id === params.toBotId) ||
      (params.toBotHandle && s.config.name.toLowerCase() === normalizeHandle(params.toBotHandle)),
  );
  if (!target) {
    emitToWebview({
      type: 'ui:notification',
      level: 'error',
      message: `Bot destino não encontrado (${params.toBotHandle ?? params.toBotId ?? '?'}).`,
    });
    return;
  }

  const sourceBot = params.fromBotId
    ? mock.hub.sessions.find((s) => s.config.id === params.fromBotId)
    : undefined;
  const fromBotName = sourceBot ? sourceBot.config.name : '@usuario';

  if (params.source === 'user') {
    mock.hub.turnLock = {
      chainDepth: 0,
      maxChainedHandoffs: mock.hub.handoffConfig.maxChainedHandoffs,
      locked: false,
    };
  }

  const nextDepth = params.source === 'auto' ? mock.hub.turnLock.chainDepth + 1 : 0;
  const blocked =
    params.source === 'auto' &&
    mock.hub.turnLock.chainDepth >= mock.hub.handoffConfig.maxChainedHandoffs;

  const command = `[Handoff de ${fromBotName}] Leia .memoria/handoffs.log e execute: ${action}. Atualize .memoria/handoffs.log ao concluir, sem verbosidade.`;

  const event: HandoffEvent = {
    id: `ho-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    fromBotId: sourceBot?.config.id,
    fromBotName,
    toBotId: target.config.id,
    toBotName: target.config.name,
    action,
    command,
    source: params.source,
    chainDepth: blocked ? mock.hub.turnLock.chainDepth : nextDepth,
    blockedByTurnLock: blocked,
  };

  if (blocked) {
    mock.hub.turnLock = {
      chainDepth: mock.hub.turnLock.chainDepth,
      maxChainedHandoffs: mock.hub.handoffConfig.maxChainedHandoffs,
      locked: true,
      pendingHandoff: event,
    };
    mock.hub.recentHandoffs = [event, ...mock.hub.recentHandoffs].slice(0, 20);
    emitToWebview({
      type: 'handoff:event',
      event,
      turnLock: { ...mock.hub.turnLock },
    });
    emitToWebview({
      type: 'ui:notification',
      level: 'warning',
      message: `Trava de Turnos bloqueou ${fromBotName} → ${target.config.name} (${mock.hub.turnLock.chainDepth}/${mock.hub.turnLock.maxChainedHandoffs}).`,
    });
    return;
  }

  executeMockHandoffDelivery(event, sourceBot, target, params.source === 'auto' ? nextDepth : 0);
}

function executeMockHandoffDelivery(
  event: HandoffEvent,
  sourceBot: BotSessionSnapshot | undefined,
  target: BotSessionSnapshot,
  newChainDepth: number,
): void {
  if (!mock) {
    return;
  }

  mock.hub.turnLock = {
    chainDepth: newChainDepth,
    maxChainedHandoffs: mock.hub.handoffConfig.maxChainedHandoffs,
    locked: false,
  };
  mock.hub.recentHandoffs = [event, ...mock.hub.recentHandoffs].slice(0, 20);

  // Append to .memoria/handoffs.log
  const logLine = `[${formatTimeStamp(event.timestamp)}] ${event.fromBotName} -> ${event.toBotName}: ${event.action}`;
  mock.hub.memory = {
    ...mock.hub.memory,
    handoffsLog: `${mock.hub.memory.handoffsLog.trimEnd()}\n${logLine}`,
    updatedAt: Date.now(),
  };
  emitToWebview({ type: 'memory:update', memory: { ...mock.hub.memory } });

  // Trigger animated handoff look-toward state on source bot
  if (sourceBot) {
    const prevTimer = mock.handoffTimers[sourceBot.config.id];
    if (prevTimer) {
      window.clearTimeout(prevTimer);
    }
    setMockBotState(sourceBot.config.id, 'handoff', {
      pid: sourceBot.pid,
      handoffTargetId: target.config.id,
      handoffTargetName: target.config.name,
    });
    mock.handoffTimers[sourceBot.config.id] = window.setTimeout(() => {
      if (mock) {
        const current = mock.hub.sessions.find((s) => s.config.id === sourceBot.config.id);
        if (current && current.state === 'handoff') {
          setMockBotState(sourceBot.config.id, 'idle', { pid: current.pid });
        }
      }
    }, 3400);
  }

  // Auto-start target if stopped
  if (target.state === 'stopped') {
    const pid = ++mock.nextPid;
    setMockBotState(target.config.id, 'working', { pid });
    emitToWebview({
      type: 'pty:data',
      botId: target.config.id,
      data: `\r\n\x1b[90m[hub] Auto-iniciando ${target.config.name} (PID ${pid})...\x1b[0m\r\n`,
    });
  } else {
    setMockBotState(target.config.id, 'working', { pid: target.pid });
  }

  // Write laconic command into target xterm
  emitToWebview({
    type: 'pty:data',
    botId: target.config.id,
    data:
      `\r\n\x1b[38;5;141m⚡ ${event.command}\x1b[0m\r\n` +
      `\x1b[36m⠋\x1b[0m Lendo \x1b[36m.memoria/handoffs.log\x1b[0m e executando tarefa...\r\n`,
  });

  window.setTimeout(() => {
    if (!mock) {
      return;
    }
    const currentTarget = mock.hub.sessions.find((s) => s.config.id === target.config.id);
    if (currentTarget && currentTarget.state === 'working') {
      emitToWebview({
        type: 'pty:data',
        botId: target.config.id,
        data:
          `\x1b[32m✓\x1b[0m Concluído: ${event.action}\r\n` +
          `\x1b[90m[memoria] .memoria/handoffs.log atualizado.\x1b[0m\r\n` +
          getPromptForBot(currentTarget.config),
      });
      setMockBotState(target.config.id, 'idle', { pid: currentTarget.pid });
    }
  }, 2200);

  emitToWebview({
    type: 'handoff:event',
    event,
    turnLock: { ...mock.hub.turnLock },
  });
}

function handleMockPtyInput(botId: string, data: string): void {
  if (!mock) {
    return;
  }
  const session = mock.hub.sessions.find((s) => s.config.id === botId);
  if (!session || session.state === 'stopped') {
    return;
  }

  // Ctrl+C
  if (data === '\x03') {
    mock.lineBuffers[botId] = '';
    emitToWebview({
      type: 'pty:data',
      botId,
      data: '^C\r\n\x1b[33m[SIGINT] Execução interrompida.\x1b[0m\r\n' + getPromptForBot(session.config),
    });
    setMockBotState(botId, 'idle', { pid: session.pid });
    return;
  }

  // Shift+Tab mode toggle
  if (data === '\x1b[Z') {
    emitToWebview({
      type: 'pty:data',
      botId,
      data:
        '\r\n\x1b[36m⇄ [Shift+Tab] Modo operacional alternado (Auto-Accept / Plan Mode)\x1b[0m\r\n' +
        getPromptForBot(session.config),
    });
    return;
  }

  // Waiting input y/n handling
  if (session.state === 'waiting_input' && (data.toLowerCase() === 'y' || data.toLowerCase() === 'n')) {
    const approved = data.toLowerCase() === 'y';
    emitToWebview({
      type: 'pty:data',
      botId,
      data:
        `${data}\r\n` +
        (approved
          ? '\x1b[32m✓ Patch aplicado em src/services/handoffEngine.ts (+3 -1)\x1b[0m\r\n'
          : '\x1b[33m✕ Patch cancelado pelo usuário.\x1b[0m\r\n') +
        getPromptForBot(session.config),
    });
    setMockBotState(botId, 'working', { pid: session.pid });
    window.setTimeout(() => {
      if (mock) {
        setMockBotState(botId, 'idle', { pid: session.pid });
      }
    }, 900);
    return;
  }

  // Handle full quick-action strings ending in \r
  if (data.length > 1 && data.endsWith('\r')) {
    const cmd = data.slice(0, -1).trim();
    mock.lineBuffers[botId] = '';
    processMockCommandLine(session, cmd);
    return;
  }

  // Interactive character-by-character typing
  for (const ch of data) {
    if (ch === '\r' || ch === '\n') {
      const cmd = (mock.lineBuffers[botId] ?? '').trim();
      mock.lineBuffers[botId] = '';
      emitToWebview({ type: 'pty:data', botId, data: '\r\n' });
      processMockCommandLine(session, cmd);
    } else if (ch === '\x7f' || ch === '\b') {
      const buf = mock.lineBuffers[botId] ?? '';
      if (buf.length > 0) {
        mock.lineBuffers[botId] = buf.slice(0, -1);
        emitToWebview({ type: 'pty:data', botId, data: '\b \b' });
      }
    } else if (ch >= ' ') {
      mock.lineBuffers[botId] = (mock.lineBuffers[botId] ?? '') + ch;
      emitToWebview({ type: 'pty:data', botId, data: ch });
    }
  }
}

function processMockCommandLine(session: BotSessionSnapshot, cmd: string): void {
  if (!mock) {
    return;
  }
  const botId = session.config.id;
  if (!cmd) {
    emitToWebview({ type: 'pty:data', botId, data: getPromptForBot(session.config) });
    return;
  }

  if (cmd === '/clear') {
    emitToWebview({ type: 'pty:clear', botId });
    emitToWebview({
      type: 'pty:data',
      botId,
      data: '\x1b[90m[sessão limpa]\x1b[0m\r\n' + getPromptForBot(session.config),
    });
    setMockBotState(botId, 'idle', { pid: session.pid });
    return;
  }

  if (cmd === '/plan') {
    setMockBotState(botId, 'working', { pid: session.pid });
    emitToWebview({
      type: 'pty:data',
      botId,
      data:
        '\x1b[36m/plan\x1b[0m\r\n' +
        '\x1b[38;5;39m◆ Modo de Planejamento ativado.\x1b[0m Lendo \x1b[36m.memoria/contexto_geral.md\x1b[0m...\r\n' +
        getPromptForBot(session.config),
    });
    window.setTimeout(() => {
      if (mock) {
        setMockBotState(botId, 'idle', { pid: session.pid });
      }
    }, 1100);
    return;
  }

  // Detect @botName handoff pattern in preview mode
  const handoffMatch = /^(?:HANDOFF\s+)?(@[a-zA-Z0-9_-]+)[:\s]+(.+)$/i.exec(cmd);
  if (handoffMatch && mock.hub.handoffConfig.autoDetectInPty) {
    const [, targetHandle, action] = handoffMatch;
    if (targetHandle.toLowerCase() !== session.config.name.toLowerCase()) {
      emitToWebview({
        type: 'pty:data',
        botId,
        data: `\x1b[35m→ Detectado handoff para ${targetHandle}\x1b[0m\r\n` + getPromptForBot(session.config),
      });
      dispatchMockHandoff({
        fromBotId: botId,
        toBotHandle: targetHandle,
        action,
        source: 'auto',
      });
      return;
    }
  }

  setMockBotState(botId, 'working', { pid: session.pid });
  emitToWebview({
    type: 'pty:data',
    botId,
    data: `\x1b[90mExecutando "${cmd}"...\x1b[0m\r\n`,
  });

  window.setTimeout(() => {
    if (!mock) {
      return;
    }
    emitToWebview({
      type: 'pty:data',
      botId,
      data: `\x1b[32m✓\x1b[0m Resposta concluída para: \x1b[37m${cmd}\x1b[0m\r\n` + getPromptForBot(session.config),
    });
    setMockBotState(botId, 'idle', { pid: session.pid });
  }, 900);
}

function handleMockMessage(message: WebviewToExtMessage): void {
  if (!mock) {
    initStandaloneMockHost();
  }
  if (!mock) {
    return;
  }

  switch (message.type) {
    case 'hub:ready': {
      emitToWebview({
        type: 'hub:state',
        state: structuredClone(mock.hub),
      });
      if (!mock.initializedOutput) {
        mock.initializedOutput = true;
        window.setTimeout(() => {
          if (!mock) {
            return;
          }
          mock.hub.sessions.forEach((session) => {
            emitToWebview({
              type: 'pty:data',
              botId: session.config.id,
              data: buildInitialAnsiBanner(session),
            });
          });
        }, 80);
      }
      break;
    }

    case 'cli:refresh': {
      window.setTimeout(() => {
        if (!mock) {
          return;
        }
        emitToWebview({
          type: 'cli:discovered',
          providers: structuredClone(mock.hub.providers),
        });
        const count = mock.hub.providers.filter((p) => p.available).length;
        emitToWebview({
          type: 'ui:notification',
          level: 'info',
          message: `PATH re-escaneado: ${count}/${mock.hub.providers.length} CLIs disponíveis.`,
        });
      }, 280);
      break;
    }

    case 'bot:create': {
      const provider = mock.hub.providers.find((p) => p.id === message.bot.cliProvider);
      if (!provider || !provider.available) {
        emitToWebview({
          type: 'ui:notification',
          level: 'error',
          message: `CLI "${message.bot.cliProvider}" não está instalado no PATH.`,
        });
        return;
      }
      const handle = normalizeHandle(message.bot.name);
      if (mock.hub.sessions.some((s) => s.config.name.toLowerCase() === handle)) {
        emitToWebview({
          type: 'ui:notification',
          level: 'error',
          message: `Já existe um bot chamado ${handle}.`,
        });
        return;
      }
      const id = message.bot.id || `bot-${Date.now()}`;
      const newSession: BotSessionSnapshot = {
        config: {
          ...message.bot,
          id,
          name: handle,
        },
        state: 'idle',
        pid: ++mock.nextPid,
        lastActivityAt: Date.now(),
        cliAvailable: true,
      };
      mock.hub.sessions.push(newSession);
      emitToWebview({
        type: 'bot:sessionsSync',
        sessions: structuredClone(mock.hub.sessions),
      });
      window.setTimeout(() => {
        emitToWebview({
          type: 'pty:data',
          botId: id,
          data: buildInitialAnsiBanner(newSession),
        });
      }, 60);
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `Bot ${handle} criado com ${provider.displayName}.`,
      });
      break;
    }

    case 'bot:update': {
      const session = mock.hub.sessions.find((s) => s.config.id === message.bot.id);
      if (!session) {
        return;
      }
      if (message.bot.cliProvider) {
        const provider = mock.hub.providers.find((p) => p.id === message.bot.cliProvider);
        if (!provider || !provider.available) {
          emitToWebview({
            type: 'ui:notification',
            level: 'error',
            message: `CLI "${message.bot.cliProvider}" não está disponível.`,
          });
          return;
        }
      }
      const nextName = message.bot.name ? normalizeHandle(message.bot.name) : session.config.name;
      if (
        mock.hub.sessions.some(
          (s) => s.config.id !== session.config.id && s.config.name.toLowerCase() === nextName,
        )
      ) {
        emitToWebview({
          type: 'ui:notification',
          level: 'error',
          message: `O handle ${nextName} já está em uso.`,
        });
        return;
      }
      session.config = {
        ...session.config,
        ...message.bot,
        name: nextName,
      };
      emitToWebview({
        type: 'bot:sessionsSync',
        sessions: structuredClone(mock.hub.sessions),
      });
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `Bot ${session.config.name} atualizado.`,
      });
      break;
    }

    case 'bot:delete': {
      const idx = mock.hub.sessions.findIndex((s) => s.config.id === message.botId);
      if (idx === -1) {
        return;
      }
      const [removed] = mock.hub.sessions.splice(idx, 1);
      emitToWebview({
        type: 'bot:sessionsSync',
        sessions: structuredClone(mock.hub.sessions),
      });
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `Bot ${removed.config.name} removido.`,
      });
      break;
    }

    case 'bot:start': {
      const session = mock.hub.sessions.find((s) => s.config.id === message.botId);
      if (!session) {
        return;
      }
      const pid = ++mock.nextPid;
      setMockBotState(message.botId, 'idle', { pid });
      emitToWebview({
        type: 'pty:data',
        botId: message.botId,
        data: '\r\n' + buildInitialAnsiBanner(session),
      });
      break;
    }

    case 'bot:stop': {
      const session = mock.hub.sessions.find((s) => s.config.id === message.botId);
      if (!session) {
        return;
      }
      setMockBotState(message.botId, 'stopped', { pid: undefined });
      emitToWebview({
        type: 'pty:data',
        botId: message.botId,
        data: '\r\n\x1b[90m[hub] Sessão PTY encerrada com limpeza de processos.\x1b[0m\r\n',
      });
      emitToWebview({ type: 'pty:exit', botId: message.botId, exitCode: 0 });
      break;
    }

    case 'bot:restart': {
      const session = mock.hub.sessions.find((s) => s.config.id === message.botId);
      if (!session) {
        return;
      }
      const pid = ++mock.nextPid;
      emitToWebview({ type: 'pty:clear', botId: message.botId });
      setMockBotState(message.botId, 'idle', { pid });
      emitToWebview({
        type: 'pty:data',
        botId: message.botId,
        data: buildInitialAnsiBanner(session),
      });
      break;
    }

    case 'bot:bootstrap': {
      const session = mock.hub.sessions.find((s) => s.config.id === message.botId);
      if (!session || session.state === 'stopped') {
        return;
      }
      emitToWebview({
        type: 'pty:data',
        botId: message.botId,
        data:
          `\r\n\x1b[32m[bootstrap]\x1b[0m Papel: ${session.config.role}\r\n` +
          `\x1b[36m[bootstrap]\x1b[0m ${BOOTSTRAP_MEMORY_DIRECTIVE}\r\n` +
          getPromptForBot(session.config),
      });
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `Diretiva de bootstrap e .memoria/ reinjetada em ${session.config.name}.`,
      });
      break;
    }

    case 'pty:input':
      handleMockPtyInput(message.botId, message.data);
      break;

    case 'pty:quickAction':
      handleMockPtyInput(message.botId, message.input);
      break;

    case 'pty:resize':
      // No-op in standalone preview
      break;

    case 'handoff:dispatch':
      dispatchMockHandoff({
        fromBotId: message.fromBotId,
        toBotId: message.toBotId,
        toBotHandle: message.toBotHandle,
        action: message.action,
        source: 'user',
      });
      break;

    case 'handoff:approvePending': {
      const pending = mock.hub.turnLock.pendingHandoff;
      if (!pending) {
        return;
      }
      const sourceBot = pending.fromBotId
        ? mock.hub.sessions.find((s) => s.config.id === pending.fromBotId)
        : undefined;
      const target = mock.hub.sessions.find((s) => s.config.id === pending.toBotId);
      if (!target) {
        return;
      }
      const approvedEvent: HandoffEvent = {
        ...pending,
        blockedByTurnLock: false,
        chainDepth: 0,
        timestamp: Date.now(),
      };
      executeMockHandoffDelivery(approvedEvent, sourceBot, target, 0);
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `Handoff aprovado e Trava de Turnos resetada (${approvedEvent.fromBotName} → ${approvedEvent.toBotName}).`,
      });
      break;
    }

    case 'handoff:resetTurnLock': {
      mock.hub.turnLock = {
        chainDepth: 0,
        maxChainedHandoffs: mock.hub.handoffConfig.maxChainedHandoffs,
        locked: false,
      };
      emitToWebview({
        type: 'handoff:turnLockUpdate',
        turnLock: { ...mock.hub.turnLock },
      });
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: 'Trava de Turnos resetada para 0.',
      });
      break;
    }

    case 'handoff:updateConfig': {
      mock.hub.handoffConfig = {
        ...mock.hub.handoffConfig,
        ...message.config,
      };
      mock.hub.turnLock = {
        ...mock.hub.turnLock,
        maxChainedHandoffs: mock.hub.handoffConfig.maxChainedHandoffs,
      };
      emitToWebview({
        type: 'hub:state',
        state: structuredClone(mock.hub),
      });
      break;
    }

    case 'memory:refresh': {
      emitToWebview({ type: 'memory:update', memory: { ...mock.hub.memory } });
      break;
    }

    case 'memory:saveFile': {
      const fieldMap: Record<MemoryFileName, 'contextoGeral' | 'handoffsLog' | 'pendencias'> = {
        'contexto_geral.md': 'contextoGeral',
        'handoffs.log': 'handoffsLog',
        'pendencias.md': 'pendencias',
      };
      const key = fieldMap[message.file];
      mock.hub.memory = {
        ...mock.hub.memory,
        [key]: message.content,
        updatedAt: Date.now(),
      };
      emitToWebview({ type: 'memory:update', memory: { ...mock.hub.memory } });
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `.memoria/${message.file} salvo com sucesso.`,
      });
      break;
    }

    case 'memory:openInEditor': {
      emitToWebview({
        type: 'ui:notification',
        level: 'info',
        message: `Preview: no VS Code abriria .memoria/${message.file} no editor.`,
      });
      break;
    }
  }
}

/* ==========================================================================
   Standalone Preview Demo Helpers (no-op inside real VS Code)
   ========================================================================== */

export function triggerPreviewHandoffDemo(): void {
  if (!isStandalonePreview() || !mock || mock.hub.sessions.length < 2) {
    return;
  }
  const [first, second] = mock.hub.sessions;
  dispatchMockHandoff({
    fromBotId: first.config.id,
    toBotId: second.config.id,
    action: 'Validar testes Vitest da Trava de Turnos e atualizar .memoria/handoffs.log',
    source: 'auto',
  });
}

export function triggerPreviewTurnLockDemo(): void {
  if (!isStandalonePreview() || !mock || mock.hub.sessions.length < 2) {
    return;
  }
  const source = mock.hub.sessions[1] ?? mock.hub.sessions[0];
  const target = mock.hub.sessions[2] ?? mock.hub.sessions[0];
  mock.hub.turnLock = {
    chainDepth: mock.hub.handoffConfig.maxChainedHandoffs,
    maxChainedHandoffs: mock.hub.handoffConfig.maxChainedHandoffs,
    locked: false,
  };
  dispatchMockHandoff({
    fromBotId: source.config.id,
    toBotId: target.config.id,
    action: 'Auditar cobertura de edge cases e liberar build final',
    source: 'auto',
  });
}

export function cyclePreviewBotState(botId: string): void {
  if (!isStandalonePreview() || !mock) {
    return;
  }
  const session = mock.hub.sessions.find((s) => s.config.id === botId);
  if (!session) {
    return;
  }
  const order: BotRuntimeState[] = ['idle', 'working', 'waiting_input', 'handoff', 'error', 'stopped'];
  const next = order[(order.indexOf(session.state) + 1) % order.length];
  const target = mock.hub.sessions.find((s) => s.config.id !== botId);
  setMockBotState(botId, next, {
    pid: next === 'stopped' ? undefined : (session.pid ?? ++mock.nextPid),
    handoffTargetId: next === 'handoff' ? target?.config.id : undefined,
    handoffTargetName: next === 'handoff' ? target?.config.name : undefined,
    waitingReason: next === 'waiting_input' ? 'Permitir execução de comando no workspace? [y/n]' : undefined,
    errorMessage: next === 'error' ? 'Falha simulada ao iniciar PTY (teste visual).' : undefined,
  });
}

export function togglePreviewProviderAvailability(providerId: CliProviderId): void {
  if (!isStandalonePreview() || !mock) {
    return;
  }
  const provider = mock.hub.providers.find((p) => p.id === providerId);
  if (!provider) {
    return;
  }
  provider.available = !provider.available;
  if (provider.available && !provider.resolvedPath) {
    provider.resolvedPath = `C:\\Users\\dev\\.local\\bin\\${provider.binaryCandidates[0]}.exe`;
    provider.spawnCommand = provider.resolvedPath;
    provider.version = '1.0.0-preview';
  }
  mock.hub.sessions.forEach((s) => {
    if (s.config.cliProvider === providerId) {
      s.cliAvailable = provider.available;
    }
  });
  emitToWebview({ type: 'cli:discovered', providers: structuredClone(mock.hub.providers) });
  emitToWebview({ type: 'bot:sessionsSync', sessions: structuredClone(mock.hub.sessions) });
}
