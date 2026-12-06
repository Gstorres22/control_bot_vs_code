import {
  BOOTSTRAP_MEMORY_DIRECTIVE,
  type BotConfig,
  type MemorySnapshot,
} from '../shared/types';
import type { PtyDisposable, PtyExitData, PtyProcess } from './ptyLoader';
import { tryGetVscode } from './vscodeBridge';

export interface CopilotCancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => unknown): { dispose(): void };
}

export interface CopilotCancellationSourceLike {
  readonly token: CopilotCancellationTokenLike;
  cancel(): void;
  dispose(): void;
}

export interface CopilotLmModelLike {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly family: string;
  readonly version?: string;
  readonly maxInputTokens?: number;
  sendRequest(
    messages: unknown[],
    options?: Record<string, unknown>,
    token?: CopilotCancellationTokenLike
  ): PromiseLike<{ text: AsyncIterable<string> }>;
}

export interface CopilotLmAdapter {
  selectChatModels(selector: {
    vendor: string;
    family?: string;
  }): Promise<CopilotLmModelLike[]>;
  createUserMessage(content: string): unknown;
  createAssistantMessage(content: string): unknown;
  createCancellationTokenSource(): CopilotCancellationSourceLike;
  isLanguageModelError(error: unknown): boolean;
  getLanguageModelErrorCode(error: unknown): string | undefined;
}

export interface CopilotMemoryReaderLike {
  readSnapshot(): Promise<MemorySnapshot>;
  getSnapshot(): MemorySnapshot;
}

export interface CopilotLmSessionOptions {
  bot: BotConfig;
  cols?: number;
  rows?: number;
  memoryService?: CopilotMemoryReaderLike;
  adapter?: CopilotLmAdapter;
  log?: (line: string) => void;
  onModelChange?: (modelLabel: string | undefined) => void;
  onBusyChange?: (busy: boolean) => void;
  /** Current hub roster + messaging rules, re-read on every request (bots can be added anytime) */
  getHubRosterText?: () => string;
}

interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

const MAX_HISTORY_TURNS = 20;
const MAX_MEMORY_CONTEXT_CHARS = 3500;
const PROMPT_TEXT = '\x1b[36mcopilot (ext) > \x1b[0m';

/**
 * Fallback pure-JS CancellationTokenSource used in tests when vscode is absent.
 */
export function createSimpleCancellationTokenSource(): CopilotCancellationSourceLike {
  let cancelled = false;
  const listeners = new Set<() => unknown>();

  const token: CopilotCancellationTokenLike = {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested(listener: () => unknown) {
      if (cancelled) {
        listener();
        return { dispose: () => undefined };
      }
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
  };

  return {
    token,
    cancel() {
      if (cancelled) {
        return;
      }
      cancelled = true;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // Ignore listener failure
        }
      }
      listeners.clear();
    },
    dispose() {
      listeners.clear();
    },
  };
}

/**
 * Default adapter backed by VS Code's official `vscode.lm` API (VS Code 1.90+).
 */
export function createVscodeCopilotLmAdapter(): CopilotLmAdapter {
  return {
    async selectChatModels(selector) {
      const vscodeApi = tryGetVscode();
      if (!vscodeApi?.lm || typeof vscodeApi.lm.selectChatModels !== 'function') {
        return [];
      }
      const models = await vscodeApi.lm.selectChatModels(selector);
      return models as unknown as CopilotLmModelLike[];
    },
    createUserMessage(content: string) {
      const vscodeApi = tryGetVscode();
      if (vscodeApi?.LanguageModelChatMessage?.User) {
        return vscodeApi.LanguageModelChatMessage.User(content);
      }
      return { role: 'user', content };
    },
    createAssistantMessage(content: string) {
      const vscodeApi = tryGetVscode();
      if (vscodeApi?.LanguageModelChatMessage?.Assistant) {
        return vscodeApi.LanguageModelChatMessage.Assistant(content);
      }
      return { role: 'assistant', content };
    },
    createCancellationTokenSource() {
      const vscodeApi = tryGetVscode();
      if (vscodeApi?.CancellationTokenSource) {
        return new vscodeApi.CancellationTokenSource();
      }
      return createSimpleCancellationTokenSource();
    },
    isLanguageModelError(error: unknown): boolean {
      const vscodeApi = tryGetVscode();
      if (vscodeApi?.LanguageModelError && error instanceof vscodeApi.LanguageModelError) {
        return true;
      }
      const errObj = error as { name?: unknown; code?: unknown } | null | undefined;
      return errObj?.name === 'LanguageModelError' || typeof errObj?.code === 'string';
    },
    getLanguageModelErrorCode(error: unknown): string | undefined {
      const errObj = error as { code?: unknown } | null | undefined;
      return typeof errObj?.code === 'string' ? errObj.code : undefined;
    },
  };
}

/**
 * Extracts `--model <name>`, `--model=<name>`, or `-m <name>` from raw bot startup flags.
 */
export function extractModelFlag(rawFlags: string): string | undefined {
  const trimmed = rawFlags.trim();
  if (!trimmed) {
    return undefined;
  }

  const eqMatch = trimmed.match(/(?:^|\s)--model=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (eqMatch) {
    return (eqMatch[1] || eqMatch[2] || eqMatch[3] || '').trim() || undefined;
  }

  const spaceMatch = trimmed.match(/(?:^|\s)(?:--model|-m)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (spaceMatch) {
    return (spaceMatch[1] || spaceMatch[2] || spaceMatch[3] || '').trim() || undefined;
  }

  return undefined;
}

function getModelDisplayLabel(model: CopilotLmModelLike): string {
  return (model.family || model.id || model.name || 'copilot').trim();
}

function matchPreferredModel(
  models: readonly CopilotLmModelLike[],
  preferred?: string
): CopilotLmModelLike | undefined {
  if (models.length === 0) {
    return undefined;
  }

  if (preferred) {
    const query = preferred.trim().toLowerCase();
    const exact = models.find(
      (m) =>
        m.family.toLowerCase() === query ||
        m.id.toLowerCase() === query ||
        m.name.toLowerCase() === query
    );
    if (exact) {
      return exact;
    }
    const partial = models.find(
      (m) =>
        m.family.toLowerCase().includes(query) ||
        m.id.toLowerCase().includes(query) ||
        m.name.toLowerCase().includes(query)
    );
    if (partial) {
      return partial;
    }
  }

  const gpt4o = models.find((m) => m.family.toLowerCase().includes('gpt-4o'));
  return gpt4o ?? models[0];
}

function normalizeTerminalNewlines(chunk: string): string {
  return chunk.replace(/\r?\n/g, '\r\n');
}

function formatLanguageModelErrorMessage(
  error: unknown,
  adapter: CopilotLmAdapter
): string {
  const rawMessage = error instanceof Error ? error.message : String(error);

  if (adapter.isLanguageModelError(error)) {
    const code = (adapter.getLanguageModelErrorCode(error) ?? '').toLowerCase();
    if (code.includes('nopermission') || code.includes('consent') || /permission|consent|auth/i.test(rawMessage)) {
      return `Permissão/autenticação necessária no GitHub Copilot (${rawMessage}). Aceite o consentimento no VS Code ou verifique seu login no GitHub Copilot Chat.`;
    }
    if (code.includes('blocked') || code.includes('quota') || /quota|rate|limit/i.test(rawMessage)) {
      return `Limite de uso ou bloqueio do GitHub Copilot atingido (${rawMessage}). Tente outro modelo com /model ou aguarde.`;
    }
    if (code.includes('notfound') || /not found|unavailable/i.test(rawMessage)) {
      return `Modelo Copilot indisponível (${rawMessage}). Use /model para listar e selecionar outro modelo ativo.`;
    }
    return `Erro do GitHub Copilot (vscode.lm): ${rawMessage}`;
  }

  return `Falha na requisição ao GitHub Copilot: ${rawMessage}`;
}

/**
 * Virtual terminal implementing `PtyProcess` backed exclusively by VS Code's official
 * GitHub Copilot Extension (`vscode.lm.selectChatModels({ vendor: 'copilot' })`).
 *
 * Provides full interactive xterm.js line editing, streaming token output, `/model`,
 * `/plan`, `/clear`, `/help`, `Ctrl+C` cancellation, `.memoria/` bootstrap context,
 * and automatic output streaming for `BotStateTracker` & `HandoffEngine`.
 */
export class CopilotLmSession implements PtyProcess {
  public readonly pid = 0;
  public cols: number;
  public rows: number;
  public readonly process = 'vscode.lm:copilot';

  private readonly bot: BotConfig;
  private readonly memoryService?: CopilotMemoryReaderLike;
  private readonly adapter: CopilotLmAdapter;
  private readonly log?: (line: string) => void;
  private readonly onModelChange?: (modelLabel: string | undefined) => void;
  private readonly onBusyChange?: (busy: boolean) => void;
  private readonly getHubRosterText?: () => string;

  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyExitData) => void>();

  private models: CopilotLmModelLike[] = [];
  private activeModel?: CopilotLmModelLike;
  private history: ConversationTurn[] = [];
  private planMode = false;
  private bootstrapContext = '';
  private lineBuffer = '';
  private disposed = false;
  private initialized = false;
  private activeCancellation?: CopilotCancellationSourceLike;
  private turnQueue: Promise<void> = Promise.resolve();

  constructor(options: CopilotLmSessionOptions) {
    this.bot = { ...options.bot };
    this.cols = options.cols ?? 100;
    this.rows = options.rows ?? 30;
    this.memoryService = options.memoryService;
    this.adapter = options.adapter ?? createVscodeCopilotLmAdapter();
    this.log = options.log;
    this.onModelChange = options.onModelChange;
    this.onBusyChange = options.onBusyChange;
    this.getHubRosterText = options.getHubRosterText;
  }

  public getActiveModel(): string | undefined {
    return this.activeModel ? getModelDisplayLabel(this.activeModel) : undefined;
  }

  public getAvailableModels(): string[] {
    return this.models.map(getModelDisplayLabel);
  }

  public isPlanMode(): boolean {
    return this.planMode;
  }

  public onData(listener: (data: string) => void): PtyDisposable {
    this.dataListeners.add(listener);
    return {
      dispose: () => {
        this.dataListeners.delete(listener);
      },
    };
  }

  public onExit(listener: (event: PtyExitData) => void): PtyDisposable {
    this.exitListeners.add(listener);
    return {
      dispose: () => {
        this.exitListeners.delete(listener);
      },
    };
  }

  public resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }

  /**
   * Initializes available Copilot models from `vscode.lm`, loads `.memoria/` context,
   * and prints the interactive welcome header & prompt into xterm.js.
   */
  public async initialize(): Promise<void> {
    if (this.initialized || this.disposed) {
      return;
    }
    this.initialized = true;

    const preferredFlag = extractModelFlag(this.bot.flags);
    await this.refreshModels(preferredFlag);
    await this.refreshBootstrapContext();

    const modelLabel = this.getActiveModel();
    this.emitData('\x1b[1;36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m\r\n');
    this.emitData(
      `\x1b[1;36m${this.bot.name}\x1b[0m · \x1b[1mGitHub Copilot\x1b[0m \x1b[32m(Extensão VS Code · vscode.lm)\x1b[0m\r\n`
    );

    if (modelLabel) {
      this.emitData(
        `\x1b[90mModelo ativo:\x1b[0m \x1b[35m${modelLabel}\x1b[0m \x1b[90m(${this.models.length} disponível${this.models.length === 1 ? '' : 'is'})\x1b[0m\r\n`
      );
      this.log?.(
        `[CopilotLM] Sessão ${this.bot.name} pronta com modelo "${modelLabel}" (${this.models.length} modelos).`
      );
    } else {
      this.emitData(
        '\x1b[33m[aviso] Nenhum modelo Copilot retornado por vscode.lm no momento.\x1b[0m\r\n'
      );
      this.emitData(
        '\x1b[90mVerifique se a extensão GitHub Copilot Chat está instalada e autenticada no VS Code, ou tente enviar uma mensagem para solicitar permissão.\x1b[0m\r\n'
      );
      this.log?.(
        `[CopilotLM] Sessão ${this.bot.name} iniciada sem modelos ativos em vscode.lm.`
      );
    }

    this.emitData(
      '\x1b[90mComandos: /model · /plan · /clear · /help · Ctrl+C cancela\x1b[0m\r\n'
    );
    this.emitData('\x1b[1;36m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m\r\n');
    this.emitPrompt();
  }

  /**
   * Refreshes `.memoria/` bootstrap context and reports confirmation to the terminal.
   */
  public injectBootstrap(): void {
    if (this.disposed) {
      return;
    }
    void this.refreshBootstrapContext().then(() => {
      if (this.disposed) {
        return;
      }
      this.emitData(
        `\r\n\x1b[32m[bootstrap]\x1b[0m Contexto de \x1b[36m.memoria/\x1b[0m e papel de \x1b[1m${this.bot.name}\x1b[0m sincronizados.\r\n`
      );
      this.emitPrompt();
    });
  }

  /**
   * Programmatically submits a prompt (e.g. from the Sidebar Chat Input Bar or HandoffEngine)
   * and returns a Promise that resolves once the turn finishes streaming.
   */
  public sendPrompt(prompt: string): Promise<void> {
    const clean = prompt.trim();
    if (!clean || this.disposed) {
      return Promise.resolve();
    }

    // Echo user prompt clearly in the terminal transcript
    this.lineBuffer = '';
    this.emitData(`${clean}\r\n`);
    return this.enqueueTurn(() => this.handleSubmittedLine(clean));
  }

  /**
   * Fire-and-forget prompt submission used by interactive UI handlers so the caller
   * gets immediate responsiveness while tokens stream live into xterm.js.
   */
  public submitPrompt(prompt: string): void {
    void this.sendPrompt(prompt);
  }

  /**
   * Handles raw keystrokes, Quick Actions, and pasted text directly from xterm.js.
   */
  public write(data: string): void {
    if (this.disposed || !data) {
      return;
    }

    let i = 0;
    while (i < data.length) {
      const ch = data[i];

      // Ctrl+C -> cancel active generation or clear line buffer
      if (ch === '\x03') {
        this.handleInterrupt();
        i++;
        continue;
      }

      // Escape sequences
      if (ch === '\x1b') {
        // Shift+Tab (\x1b[Z) -> toggle planning mode natively
        if (data.startsWith('\x1b[Z', i)) {
          this.togglePlanMode();
          i += 3;
          continue;
        }
        // Skip CSI sequence (\x1b[ ... finalByte)
        if (data[i + 1] === '[') {
          i += 2;
          while (i < data.length && !(data.charCodeAt(i) >= 0x40 && data.charCodeAt(i) <= 0x7e)) {
            i++;
          }
          if (i < data.length) {
            i++;
          }
          continue;
        }
        // Skip 2-byte ESC sequence
        i += Math.min(2, data.length - i);
        continue;
      }

      // Enter (\r, \n, or \r\n)
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && data[i + 1] === '\n') {
          i++;
        }
        const submitted = this.lineBuffer.trim();
        this.lineBuffer = '';
        this.emitData('\r\n');
        if (submitted) {
          void this.enqueueTurn(() => this.handleSubmittedLine(submitted));
        } else {
          this.emitPrompt();
        }
        i++;
        continue;
      }

      // Backspace / DEL
      if (ch === '\x7f' || ch === '\b') {
        if (this.lineBuffer.length > 0) {
          this.lineBuffer = this.lineBuffer.slice(0, -1);
          this.emitData('\b \b');
        }
        i++;
        continue;
      }

      // Ctrl+U -> clear current line
      if (ch === '\x15') {
        if (this.lineBuffer.length > 0) {
          this.emitData('\b \b'.repeat(this.lineBuffer.length));
          this.lineBuffer = '';
        }
        i++;
        continue;
      }

      // Ignore other non-printable control characters
      const code = ch.charCodeAt(0);
      if (code < 0x20 && ch !== '\t') {
        i++;
        continue;
      }

      // Printable text (and Tab)
      const printable = ch === '\t' ? '  ' : ch;
      this.lineBuffer += printable;
      this.emitData(printable);
      i++;
    }
  }

  public kill(_signal?: string): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    if (this.activeCancellation) {
      try {
        this.activeCancellation.cancel();
        this.activeCancellation.dispose();
      } catch {
        // Ignore cancellation cleanup failure
      }
      this.activeCancellation = undefined;
    }

    for (const listener of [...this.exitListeners]) {
      try {
        listener({ exitCode: 0 });
      } catch {
        // Ignore listener error
      }
    }

    this.dataListeners.clear();
    this.exitListeners.clear();
  }

  private enqueueTurn(task: () => Promise<void>): Promise<void> {
    const next = this.turnQueue.then(task, task);
    this.turnQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private handleInterrupt(): void {
    if (this.activeCancellation) {
      this.activeCancellation.cancel();
      this.emitData('^C\r\n\x1b[33m[copilot] Geração cancelada pelo usuário.\x1b[0m\r\n');
      return;
    }

    this.lineBuffer = '';
    this.emitData('^C\r\n');
    this.emitPrompt();
  }

  private togglePlanMode(): void {
    this.planMode = !this.planMode;
    this.emitData(
      `\r\n\x1b[35m[plan]\x1b[0m Modo de planejamento: ${
        this.planMode ? '\x1b[32mATIVADO\x1b[0m' : '\x1b[90mDESATIVADO\x1b[0m'
      }\r\n`
    );
    this.emitPrompt();
  }

  private async handleSubmittedLine(line: string): Promise<void> {
    if (this.disposed) {
      return;
    }

    const lower = line.toLowerCase();

    if (lower === '/help') {
      this.emitData(
        [
          '\x1b[1;36mComandos GitHub Copilot (Extensão VS Code):\x1b[0m',
          '  \x1b[36m/model\x1b[0m           Lista modelos disponíveis do Copilot',
          '  \x1b[36m/model <nome>\x1b[0m    Alterna o modelo ativo (nome, família ou índice)',
          '  \x1b[36m/plan\x1b[0m            Alterna modo de planejamento estruturado',
          '  \x1b[36m/clear\x1b[0m           Limpa histórico desta conversa',
          '  \x1b[36m/bootstrap\x1b[0m       Recarrega contexto de .memoria/ e papel do bot',
          '  \x1b[36mCtrl+C\x1b[0m           Cancela a resposta em andamento',
          '',
        ].join('\r\n')
      );
      this.emitPrompt();
      return;
    }

    if (lower === '/clear') {
      this.history = [];
      this.emitData('\x1b[32m[clear]\x1b[0m Histórico da conversa limpo.\r\n');
      this.emitPrompt();
      return;
    }

    if (lower === '/plan') {
      this.planMode = !this.planMode;
      this.emitData(
        `\x1b[35m[plan]\x1b[0m Modo de planejamento: ${
          this.planMode ? '\x1b[32mATIVADO\x1b[0m' : '\x1b[90mDESATIVADO\x1b[0m'
        }\r\n`
      );
      this.emitPrompt();
      return;
    }

    if (lower === '/bootstrap') {
      await this.refreshBootstrapContext();
      this.emitData(
        `\x1b[32m[bootstrap]\x1b[0m Contexto de .memoria/ atualizado para ${this.bot.name}.\r\n`
      );
      this.emitPrompt();
      return;
    }

    if (lower === '/model' || lower.startsWith('/model ')) {
      const target = line.slice('/model'.length).trim();
      await this.handleModelCommand(target);
      this.emitPrompt();
      return;
    }

    await this.executeChatTurn(line);
  }

  private async handleModelCommand(target: string): Promise<void> {
    if (this.models.length === 0) {
      await this.refreshModels(target || extractModelFlag(this.bot.flags));
    }

    if (this.models.length === 0) {
      this.emitData(
        '\x1b[33m[model]\x1b[0m Nenhum modelo Copilot detectado em vscode.lm.\r\n'
      );
      return;
    }

    if (!target) {
      this.emitData('\x1b[1;36mModelos disponíveis no GitHub Copilot (vscode.lm):\x1b[0m\r\n');
      this.models.forEach((model, idx) => {
        const isCurrent = this.activeModel?.id === model.id;
        const marker = isCurrent ? '\x1b[32m*\x1b[0m' : ' ';
        this.emitData(
          `  ${marker} ${idx + 1}. \x1b[35m${getModelDisplayLabel(model)}\x1b[0m \x1b[90m(${model.name || model.id})\x1b[0m\r\n`
        );
      });
      this.emitData('\x1b[90mUse "/model <nome ou número>" para trocar.\x1b[0m\r\n');
      return;
    }

    // Allow selecting by 1-based index or by name/family substring
    let chosen: CopilotLmModelLike | undefined;
    const numericIndex = Number.parseInt(target, 10);
    if (
      /^\d+$/.test(target) &&
      numericIndex >= 1 &&
      numericIndex <= this.models.length
    ) {
      chosen = this.models[numericIndex - 1];
    } else {
      chosen = matchPreferredModel(this.models, target);
    }

    if (!chosen) {
      this.emitData(
        `\x1b[33m[model]\x1b[0m Modelo "${target}" não encontrado. Use /model para listar.\r\n`
      );
      return;
    }

    this.activeModel = chosen;
    const label = getModelDisplayLabel(chosen);
    this.onModelChange?.(label);
    this.log?.(`[CopilotLM] ${this.bot.name} trocou modelo para "${label}".`);
    this.emitData(`\x1b[32m[model]\x1b[0m Modelo ativo alterado para \x1b[35m${label}\x1b[0m.\r\n`);
  }

  private async executeChatTurn(prompt: string): Promise<void> {
    if (!this.activeModel) {
      await this.refreshModels(extractModelFlag(this.bot.flags));
    }

    const model = this.activeModel;
    if (!model) {
      this.emitData(
        '\x1b[31m[erro]\x1b[0m Nenhum modelo GitHub Copilot disponível via vscode.lm. Verifique se a extensão GitHub Copilot Chat está instalada e autenticada no VS Code.\r\n'
      );
      this.emitPrompt();
      return;
    }

    await this.refreshBootstrapContext();

    const messages: unknown[] = [];
    const preamble = this.buildSystemPreamble();
    if (preamble) {
      messages.push(this.adapter.createUserMessage(preamble));
    }

    for (const turn of this.history.slice(-MAX_HISTORY_TURNS)) {
      if (turn.role === 'user') {
        messages.push(this.adapter.createUserMessage(turn.content));
      } else {
        messages.push(this.adapter.createAssistantMessage(turn.content));
      }
    }
    messages.push(this.adapter.createUserMessage(prompt));

    const cancellation = this.adapter.createCancellationTokenSource();
    this.activeCancellation = cancellation;
    this.onBusyChange?.(true);

    const modelLabel = getModelDisplayLabel(model);
    this.log?.(
      `[CopilotLM] ${this.bot.name} enviando prompt (${prompt.length} chars) -> ${modelLabel}`
    );

    let fullResponse = '';
    try {
      const response = await model.sendRequest(
        messages,
        {
          justification: `Multi-CLI Bot Hub: conversa interativa com ${this.bot.name}`,
        },
        cancellation.token
      );

      for await (const fragment of response.text) {
        if (this.disposed || cancellation.token.isCancellationRequested) {
          break;
        }
        if (fragment) {
          fullResponse += fragment;
          this.emitData(normalizeTerminalNewlines(fragment));
        }
      }

      if (!this.disposed && !cancellation.token.isCancellationRequested) {
        this.history.push({ role: 'user', content: prompt });
        this.history.push({ role: 'assistant', content: fullResponse });
        if (this.history.length > MAX_HISTORY_TURNS * 2) {
          this.history = this.history.slice(-MAX_HISTORY_TURNS * 2);
        }
        this.emitData('\r\n');
      }
    } catch (error) {
      if (!this.disposed && !cancellation.token.isCancellationRequested) {
        const formatted = formatLanguageModelErrorMessage(error, this.adapter);
        this.log?.(`[CopilotLM] Erro (${this.bot.name}): ${formatted}`);
        this.emitData(`\r\n\x1b[31m[erro]\x1b[0m ${formatted}\r\n`);
      }
    } finally {
      if (this.activeCancellation === cancellation) {
        this.activeCancellation = undefined;
      }
      try {
        cancellation.dispose();
      } catch {
        // Ignore disposal error
      }
      this.onBusyChange?.(false);
      if (!this.disposed) {
        this.emitPrompt();
      }
    }
  }

  private async refreshModels(preferred?: string): Promise<void> {
    try {
      const selected = await this.adapter.selectChatModels({ vendor: 'copilot' });
      this.models = Array.isArray(selected) ? selected : [];
      this.activeModel = matchPreferredModel(this.models, preferred);
      this.onModelChange?.(this.getActiveModel());
    } catch (error) {
      this.log?.(
        `[CopilotLM] Falha ao consultar vscode.lm.selectChatModels: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      this.models = [];
      this.activeModel = undefined;
      this.onModelChange?.(undefined);
    }
  }

  private async refreshBootstrapContext(): Promise<void> {
    if (!this.memoryService) {
      this.bootstrapContext = '';
      return;
    }

    try {
      const snap = await this.memoryService.readSnapshot();
      const parts: string[] = [];
      if (snap.contextoGeral.trim()) {
        parts.push(`--- .memoria/contexto_geral.md ---\n${snap.contextoGeral.trim()}`);
      }
      if (snap.handoffsLog.trim()) {
        const logTail = snap.handoffsLog.trim().slice(-1000);
        parts.push(`--- .memoria/handoffs.log (recente) ---\n${logTail}`);
      }
      const joined = parts.join('\n\n');
      this.bootstrapContext =
        joined.length > MAX_MEMORY_CONTEXT_CHARS
          ? joined.slice(0, MAX_MEMORY_CONTEXT_CHARS)
          : joined;
    } catch {
      // Best-effort memory snapshot
    }
  }

  private buildSystemPreamble(): string {
    const lines: string[] = [];
    const role = this.bot.role.replace(/\s+/g, ' ').trim();
    lines.push(
      `Você está atuando como ${this.bot.name} dentro do Multi-CLI Bot Hub no VS Code.`
    );
    if (role) {
      lines.push(`Papel: ${role}.`);
    }
    lines.push(`Regra de memória compartilhada: ${BOOTSTRAP_MEMORY_DIRECTIVE}`);
    lines.push(
      'Para delegar uma tarefa ou responder a outro bot do hub, escreva uma linha começando com "HANDOFF @handle: <mensagem objetiva>" (texto puro, sem Markdown, em uma única linha).'
    );
    const roster = this.getHubRosterText?.().trim();
    if (roster) {
      lines.push(roster);
    }
    if (this.planMode) {
      lines.push(
        'MODO DE PLANEJAMENTO ATIVO: apresente primeiro um plano enxuto e objetivo em etapas antes de propor código.'
      );
    }
    if (this.bootstrapContext) {
      lines.push('');
      lines.push(this.bootstrapContext);
    }
    return lines.join('\n');
  }

  private emitPrompt(): void {
    if (!this.disposed) {
      this.emitData(PROMPT_TEXT);
    }
  }

  private emitData(chunk: string): void {
    if (this.disposed || !chunk) {
      return;
    }
    for (const listener of [...this.dataListeners]) {
      try {
        listener(chunk);
      } catch {
        // Isolate listener error
      }
    }
  }
}
