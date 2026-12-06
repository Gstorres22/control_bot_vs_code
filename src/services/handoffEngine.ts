import * as crypto from 'node:crypto';
import type * as vscode from 'vscode';
import {
  DEFAULT_HANDOFF_CONFIG,
  type BotConfig,
  type BotSessionSnapshot,
  type HandoffConfig,
  type HandoffDispatchRequest,
  type HandoffDispatchResult,
  type HandoffEvent,
  type HandoffSource,
  type MemorySnapshot,
  type TurnLockState,
} from '../shared/types';
import { stripAnsi, type PtyDataEvent, type PtyExitEvent } from './ptyManager';
import { TypedEventEmitter } from './vscodeBridge';

export interface HandoffBotStoreLike {
  listBots(): BotConfig[];
  getBot(id: string): BotConfig | undefined;
  getBotByHandle(handle: string): BotConfig | undefined;
}

export interface HandoffDeliveryResult {
  ok: boolean;
  session?: BotSessionSnapshot;
  error?: string;
  queued?: boolean;
  blockedBy?: string;
}

export interface HandoffPtyManagerLike {
  readonly onPtyData: vscode.Event<PtyDataEvent>;
  readonly onPtyExit: vscode.Event<PtyExitEvent>;
  isRunning(botId: string): boolean;
  /**
   * Delivers a chat line to a bot exactly like the user's chat bar does: auto-starts a stopped
   * bot, waits for the CLI to be ready and never types into startup dialogs.
   */
  sendPrompt(botId: string, prompt: string): Promise<HandoffDeliveryResult>;
  triggerHandoffState(
    fromBotId: string,
    toBotId: string,
    toBotName: string,
    durationMs?: number
  ): void;
}

export interface HandoffMemoryServiceLike {
  appendHandoffLog(entry: string): Promise<MemorySnapshot>;
}

export interface HandoffEngineOptions {
  botStore: HandoffBotStoreLike;
  ptyManager: HandoffPtyManagerLike;
  memoryService: HandoffMemoryServiceLike;
  initialConfig?: Partial<HandoffConfig>;
  /** Cooldown window in ms suppressing duplicate identical auto-handoffs (default 8000ms) */
  dedupeWindowMs?: number;
  /** Maximum number of recent handoffs retained in memory (default 50) */
  maxRecentHandoffs?: number;
  /** Clock provider for deterministic testing */
  now?: () => number;
  /**
   * How a target bot can answer another bot: `mcp` (hub MCP tool `send_to_bot`) or `text`
   * (printing a `HANDOFF @handle: ...` line). Used to tell the receiver how to reply.
   */
  getReplyChannel?: (bot: BotConfig) => 'mcp' | 'text';
  log?: (line: string) => void;
}

export interface ParsedHandoffDirective {
  toBotHandle: string;
  action: string;
}

const DEFAULT_DEDUPE_WINDOW_MS = 8000;
const DEFAULT_MAX_RECENT_HANDOFFS = 50;
const MAX_ACTION_LENGTH = 280;
/** Bot-to-bot messages sent through the hub MCP tool may carry more context than PTY directives. */
const MAX_MCP_MESSAGE_LENGTH = 2000;
const MAX_LINE_BUFFER_CHARS = 4096;

const ECHO_IGNORE_PATTERNS: readonly RegExp[] = [
  /\[Handoff de\s/i,
  /Leia \.memoria\/handoffs\.log e execute:/i,
  /Leia \.memoria\/contexto_geral\.md/i,
  /^\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s+\S+\s+->\s+@/,
];

/**
 * Normalizes a handoff action into a single concise, objective line without chitchat.
 */
export function sanitizeHandoffAction(rawAction: string, maxLength = MAX_ACTION_LENGTH): string {
  const collapsed = stripAnsi(rawAction)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .trim();

  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLength - 3).trimEnd()}...`;
}

/**
 * One-line message delivered to a bot when another bot talks to it, including how to answer
 * (hub MCP tool for MCP-capable CLIs, `HANDOFF @handle:` line for the others).
 */
export function formatBotToBotMessage(
  fromBotName: string,
  message: string,
  replyChannel: 'mcp' | 'text'
): string {
  const reply =
    replyChannel === 'mcp'
      ? `Para responder, use a ferramenta send_to_bot do servidor MCP bothub com to="${fromBotName}".`
      : `Para responder, escreva uma linha começando com "HANDOFF ${fromBotName}: " seguida da resposta.`;
  return `[Handoff de ${fromBotName}] ${message}. ${reply}`;
}

/**
 * Formats the strictly laconic 1-line command injected into the target bot's PTY stdin (RF05).
 */
export function formatLaconicHandoffCommand(
  fromBotName: string,
  action: string
): string {
  const cleanFrom = fromBotName.trim() || 'Usuário';
  const cleanAction = sanitizeHandoffAction(action);
  return `[Handoff de ${cleanFrom}] Leia .memoria/handoffs.log e execute: ${cleanAction}. Atualize .memoria/handoffs.log ao concluir, sem verbosidade.`;
}

/**
 * Formats a compact single-line audit entry persisted into `.memoria/handoffs.log`.
 */
export function formatHandoffLogEntry(
  event: Pick<
    HandoffEvent,
    'timestamp' | 'fromBotName' | 'toBotName' | 'action' | 'source' | 'chainDepth' | 'blockedByTurnLock'
  >
): string {
  const iso = new Date(event.timestamp).toISOString();
  const statusTag = event.blockedByTurnLock ? ', BLOQUEADO' : '';
  return `[${iso}] ${event.fromBotName} -> ${event.toBotName} (source=${event.source}, turno=${event.chainDepth}${statusTag}) | ${event.action}`;
}

/**
 * Parses a single PTY output line (raw or ANSI-stripped) looking for an explicit
 * bot-to-bot handoff directive:
 * - `HANDOFF @botName: <action>` / `HANDOFF @botName <action>`
 * - `@botName <action>` / `@botName: <action>`
 *
 * Strictly rejects unknown handles, self-mentions, echoed handoff prompts,
 * bootstrap prompts, and `.memoria/handoffs.log` printouts.
 */
export function parseHandoffDirectiveFromLine(
  rawLine: string,
  knownBotHandles: readonly string[],
  selfHandle?: string
): ParsedHandoffDirective | undefined {
  if (!rawLine || knownBotHandles.length === 0) {
    return undefined;
  }

  const cleanLine = stripAnsi(rawLine).trim();
  if (!cleanLine) {
    return undefined;
  }

  // Never re-trigger on echoed handoff commands, bootstrap prompts, or log lines
  for (const ignorePattern of ECHO_IGNORE_PATTERNS) {
    if (ignorePattern.test(cleanLine)) {
      return undefined;
    }
  }

  const knownMap = new Map<string, string>();
  for (const handle of knownBotHandles) {
    const trimmed = handle.trim();
    if (!trimmed) {
      continue;
    }
    const canonical = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    knownMap.set(canonical.toLowerCase(), canonical);
  }

  const normalizedSelf = selfHandle
    ? (selfHandle.trim().startsWith('@')
        ? selfHandle.trim()
        : `@${selfHandle.trim()}`
      ).toLowerCase()
    : undefined;

  // Strip optional leading bullet/prompt decorators (e.g. "- ", "* ", "> ", "→ ", "=> ", and
  // Claude Code's "● " reply marker) plus Markdown emphasis/code marks that chat models such as
  // Copilot wrap around directives ("**HANDOFF @coder:** ...", "`@coder ...`").
  const strippedPrefix = cleanLine
    .replace(/(\*\*|__|`)/g, '')
    .replace(/^(?:[-*•●⏺>❯›→]|=>)+\s*/, '')
    .trim();

  if (!strippedPrefix) {
    return undefined;
  }

  let matchedHandle: string | undefined;
  let matchedAction: string | undefined;

  // Pattern A: explicit HANDOFF keyword (anchored or preceded by sentence boundary)
  const explicitMatch = strippedPrefix.match(
    /\bHANDOFF(?:\s+(?:TO|PARA))?\s+(@[\p{L}\p{N}_-]+)\s*[:\-–—]?\s+(.+)$/iu
  );
  if (explicitMatch) {
    matchedHandle = explicitMatch[1];
    matchedAction = explicitMatch[2];
  } else {
    // Pattern B: direct @botName <action> at start of line
    const directMatch = strippedPrefix.match(
      /^(@[\p{L}\p{N}_-]+)\s*[:\-–—,]?\s+(.+)$/u
    );
    if (directMatch) {
      matchedHandle = directMatch[1];
      matchedAction = directMatch[2];
    }
  }

  if (!matchedHandle || !matchedAction) {
    return undefined;
  }

  const handleKey = matchedHandle.toLowerCase();
  const canonicalTarget = knownMap.get(handleKey);
  if (!canonicalTarget) {
    return undefined;
  }

  // Strictly prevent self-mentions
  if (normalizedSelf && handleKey === normalizedSelf) {
    return undefined;
  }

  const cleanAction = sanitizeHandoffAction(matchedAction);
  // Require meaningful action text (at least 3 letters/digits)
  const alphanumericCount = (cleanAction.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (alphanumericCount < 3) {
    return undefined;
  }

  return {
    toBotHandle: canonicalTarget,
    action: cleanAction,
  };
}

function clampMaxChainedHandoffs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_HANDOFF_CONFIG.maxChainedHandoffs;
  }
  return Math.max(1, Math.min(20, Math.floor(value)));
}

/**
 * Pure Turn Lock ("Trava de Turnos") state machine enforcing the hard cap on
 * consecutive automated bot-to-bot handoffs (default: 2 chained handoffs, blocking the 3rd).
 */
export class TurnLockController {
  private chainDepth = 0;
  private maxChainedHandoffs: number;
  private locked = false;
  private pendingHandoff?: HandoffEvent;

  constructor(maxChainedHandoffs: number = DEFAULT_HANDOFF_CONFIG.maxChainedHandoffs) {
    this.maxChainedHandoffs = clampMaxChainedHandoffs(maxChainedHandoffs);
  }

  public getState(): TurnLockState {
    return {
      chainDepth: this.chainDepth,
      maxChainedHandoffs: this.maxChainedHandoffs,
      locked: this.locked,
      pendingHandoff: this.pendingHandoff ? { ...this.pendingHandoff } : undefined,
    };
  }

  public evaluate(source: HandoffSource): { allowed: boolean; nextChainDepth: number } {
    if (source === 'user') {
      return { allowed: true, nextChainDepth: 0 };
    }

    if (this.locked || this.chainDepth >= this.maxChainedHandoffs) {
      return { allowed: false, nextChainDepth: this.chainDepth };
    }

    return { allowed: true, nextChainDepth: this.chainDepth + 1 };
  }

  public recordDispatched(source: HandoffSource): TurnLockState {
    if (source === 'user') {
      this.chainDepth = 0;
      this.locked = false;
      this.pendingHandoff = undefined;
    } else {
      this.chainDepth += 1;
      this.locked = false;
      this.pendingHandoff = undefined;
    }
    return this.getState();
  }

  public recordBlocked(event: HandoffEvent): TurnLockState {
    this.locked = true;
    this.pendingHandoff = { ...event };
    return this.getState();
  }

  public approvePending(): HandoffEvent | undefined {
    if (!this.pendingHandoff) {
      return undefined;
    }
    const approved = { ...this.pendingHandoff };
    this.chainDepth = 0;
    this.locked = false;
    this.pendingHandoff = undefined;
    return approved;
  }

  public reset(): TurnLockState {
    this.chainDepth = 0;
    this.locked = false;
    this.pendingHandoff = undefined;
    return this.getState();
  }

  /** New human turn: restart the automated chain unless a blocked handoff awaits approval. */
  public noteUserTurn(): TurnLockState {
    if (!this.pendingHandoff) {
      this.chainDepth = 0;
      this.locked = false;
    }
    return this.getState();
  }

  public setMaxChainedHandoffs(max: number): TurnLockState {
    this.maxChainedHandoffs = clampMaxChainedHandoffs(max);
    if (this.chainDepth < this.maxChainedHandoffs && !this.pendingHandoff) {
      this.locked = false;
    }
    return this.getState();
  }
}

/**
 * Orchestrates laconic user-triggered and PTY-detected bot-to-bot handoffs,
 * persists compact entries to `.memoria/handoffs.log`, triggers Grok avatar
 * directional `handoff` states, and enforces the configurable Turn Lock.
 */
export class HandoffEngine implements vscode.Disposable {
  private readonly botStore: HandoffBotStoreLike;
  private readonly ptyManager: HandoffPtyManagerLike;
  private readonly memoryService: HandoffMemoryServiceLike;
  private readonly dedupeWindowMs: number;
  private readonly maxRecentHandoffs: number;
  private readonly now: () => number;
  private readonly getReplyChannel: (bot: BotConfig) => 'mcp' | 'text';
  private readonly log?: (line: string) => void;

  private config: HandoffConfig;
  private readonly turnLock: TurnLockController;
  private readonly recentHandoffs: HandoffEvent[] = [];
  private readonly lineBuffers = new Map<string, string>();
  private readonly dedupeHashes = new Map<string, number>();
  private readonly subscriptions: vscode.Disposable[] = [];

  private dispatchQueue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  private readonly handoffEventEmitter = new TypedEventEmitter<{
    event: HandoffEvent;
    turnLock: TurnLockState;
  }>();
  private readonly turnLockEmitter = new TypedEventEmitter<TurnLockState>();

  public readonly onHandoffEvent: vscode.Event<{
    event: HandoffEvent;
    turnLock: TurnLockState;
  }> = this.handoffEventEmitter.event;

  public readonly onTurnLockChange: vscode.Event<TurnLockState> =
    this.turnLockEmitter.event;

  constructor(options: HandoffEngineOptions) {
    this.botStore = options.botStore;
    this.ptyManager = options.ptyManager;
    this.memoryService = options.memoryService;
    this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.maxRecentHandoffs = options.maxRecentHandoffs ?? DEFAULT_MAX_RECENT_HANDOFFS;
    this.now = options.now ?? Date.now;
    this.getReplyChannel = options.getReplyChannel ?? (() => 'text');
    this.log = options.log;

    this.config = {
      maxChainedHandoffs: clampMaxChainedHandoffs(
        options.initialConfig?.maxChainedHandoffs
      ),
      autoDetectInPty:
        options.initialConfig?.autoDetectInPty ?? DEFAULT_HANDOFF_CONFIG.autoDetectInPty,
    };

    this.turnLock = new TurnLockController(this.config.maxChainedHandoffs);

    this.subscriptions.push(
      this.ptyManager.onPtyData((event) => {
        this.handlePtyOutput(event);
      }),
      this.ptyManager.onPtyExit(({ botId }) => {
        this.lineBuffers.delete(botId);
      })
    );
  }

  public getConfig(): HandoffConfig {
    return { ...this.config };
  }

  public updateConfig(partial: Partial<HandoffConfig>): HandoffConfig {
    if (typeof partial.maxChainedHandoffs === 'number') {
      const clamped = clampMaxChainedHandoffs(partial.maxChainedHandoffs);
      this.config.maxChainedHandoffs = clamped;
      const nextLock = this.turnLock.setMaxChainedHandoffs(clamped);
      this.turnLockEmitter.fire(nextLock);
    }

    if (typeof partial.autoDetectInPty === 'boolean') {
      this.config.autoDetectInPty = partial.autoDetectInPty;
    }

    return this.getConfig();
  }

  public getTurnLockState(): TurnLockState {
    return this.turnLock.getState();
  }

  public getRecentHandoffs(): HandoffEvent[] {
    return this.recentHandoffs.map((event) => ({ ...event }));
  }

  public dispatchHandoff(req: HandoffDispatchRequest): Promise<HandoffDispatchResult> {
    return this.enqueue(() => this.performDispatch(req));
  }

  public approvePendingHandoff(): Promise<HandoffDispatchResult> {
    return this.enqueue(async () => {
      const pending = this.turnLock.approvePending();
      if (!pending) {
        return {
          ok: false,
          turnLock: this.turnLock.getState(),
          error: 'Nenhum handoff pendente bloqueado pela Trava de Turnos.',
        };
      }

      this.turnLockEmitter.fire(this.turnLock.getState());

      return this.performDispatch({
        fromBotId: pending.fromBotId,
        toBotId: pending.toBotId,
        toBotHandle: pending.toBotName,
        action: pending.action,
        source: 'user',
      });
    });
  }

  public resetTurnLock(): TurnLockState {
    const nextState = this.turnLock.reset();
    this.turnLockEmitter.fire(nextState);
    return nextState;
  }

  /**
   * The user spoke to a bot through the chat bar: a new human turn starts, so the chain of
   * automated bot-to-bot handoffs counts from zero again (a pending blocked handoff still
   * needs explicit approval).
   */
  public noteUserTurn(): TurnLockState {
    const before = this.turnLock.getState();
    const nextState = this.turnLock.noteUserTurn();
    if (before.chainDepth !== nextState.chainDepth || before.locked !== nextState.locked) {
      this.turnLockEmitter.fire(nextState);
    }
    return nextState;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    while (this.subscriptions.length > 0) {
      try {
        this.subscriptions.pop()?.dispose();
      } catch {
        // Ignore teardown errors
      }
    }

    this.lineBuffers.clear();
    this.dedupeHashes.clear();
    this.handoffEventEmitter.dispose();
    this.turnLockEmitter.dispose();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const resultPromise = this.dispatchQueue.then(task, task);
    this.dispatchQueue = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  }

  private async performDispatch(
    req: HandoffDispatchRequest
  ): Promise<HandoffDispatchResult> {
    const cleanAction = sanitizeHandoffAction(
      req.action,
      req.source === 'mcp' ? MAX_MCP_MESSAGE_LENGTH : MAX_ACTION_LENGTH
    );
    if (!cleanAction) {
      return {
        ok: false,
        turnLock: this.turnLock.getState(),
        error: 'Informe uma ação objetiva para o handoff.',
      };
    }

    const targetBot =
      (req.toBotId ? this.botStore.getBot(req.toBotId) : undefined) ??
      (req.toBotHandle ? this.botStore.getBotByHandle(req.toBotHandle) : undefined);

    if (!targetBot) {
      return {
        ok: false,
        turnLock: this.turnLock.getState(),
        error: `Bot destino "${req.toBotHandle ?? req.toBotId ?? ''}" não encontrado.`,
      };
    }

    const sourceBot = req.fromBotId ? this.botStore.getBot(req.fromBotId) : undefined;
    if (req.fromBotId && req.fromBotId === targetBot.id) {
      return {
        ok: false,
        turnLock: this.turnLock.getState(),
        error: `Auto-handoff bloqueado: ${targetBot.name} não pode delegar para si mesmo.`,
      };
    }

    const fromBotName = sourceBot ? sourceBot.name : 'Usuário';
    // Bot-originated messages tell the receiver how to answer back; user handoffs stay laconic
    const command =
      sourceBot && req.source !== 'user'
        ? formatBotToBotMessage(fromBotName, cleanAction, this.getReplyChannel(targetBot))
        : formatLaconicHandoffCommand(fromBotName, cleanAction);
    const evaluation = this.turnLock.evaluate(req.source);

    if (!evaluation.allowed) {
      const blockedEvent: HandoffEvent = {
        id: crypto.randomUUID(),
        timestamp: this.now(),
        fromBotId: sourceBot?.id,
        fromBotName,
        toBotId: targetBot.id,
        toBotName: targetBot.name,
        action: cleanAction,
        command,
        source: req.source,
        chainDepth: evaluation.nextChainDepth,
        blockedByTurnLock: true,
      };

      const turnLock = this.turnLock.recordBlocked(blockedEvent);
      this.pushRecentHandoff(blockedEvent);
      await this.safeAppendLog(blockedEvent);
      this.emitHandoff(blockedEvent, turnLock);

      return {
        ok: false,
        event: blockedEvent,
        turnLock,
        error: `Trava de Turnos atingida (${turnLock.chainDepth}/${turnLock.maxChainedHandoffs}). Aprove manualmente ou resete a trava para continuar.`,
      };
    }

    // Deliver through the same path as the chat bar: auto-starts a stopped target, waits for the
    // CLI to be ready and never types into startup dialogs (e.g. Claude's folder-trust prompt).
    let delivery: HandoffDeliveryResult;
    try {
      delivery = await this.ptyManager.sendPrompt(targetBot.id, command);
    } catch (error) {
      delivery = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!delivery.ok) {
      const error =
        delivery.error ?? `Não foi possível entregar a mensagem ao bot destino ${targetBot.name}.`;
      this.log?.(`[Handoff] ${fromBotName} -> ${targetBot.name} (${req.source}) falhou: ${error}`);
      return {
        ok: false,
        turnLock: this.turnLock.getState(),
        error,
      };
    }

    const turnLock = this.turnLock.recordDispatched(req.source);
    const event: HandoffEvent = {
      id: crypto.randomUUID(),
      timestamp: this.now(),
      fromBotId: sourceBot?.id,
      fromBotName,
      toBotId: targetBot.id,
      toBotName: targetBot.name,
      action: cleanAction,
      command,
      source: req.source,
      chainDepth: turnLock.chainDepth,
      blockedByTurnLock: false,
    };

    this.pushRecentHandoff(event);
    await this.safeAppendLog(event);

    // Trigger Grok avatar directional handoff animation on source bot
    if (sourceBot) {
      this.ptyManager.triggerHandoffState(sourceBot.id, targetBot.id, targetBot.name);
    }

    this.log?.(
      `[Handoff] ${fromBotName} -> ${targetBot.name} (${req.source}, turno ${turnLock.chainDepth}/${turnLock.maxChainedHandoffs}) ` +
        (delivery.queued
          ? `na fila${delivery.blockedBy ? ` — destino aguardando "${delivery.blockedBy}"` : ' — destino iniciando'}`
          : 'entregue')
    );
    this.emitHandoff(event, turnLock);
    return {
      ok: true,
      event,
      turnLock,
      queued: delivery.queued,
      blockedBy: delivery.blockedBy,
    };
  }

  private handlePtyOutput({ botId, data }: PtyDataEvent): void {
    if (this.disposed || !this.config.autoDetectInPty || !data) {
      return;
    }

    const stripped = stripAnsi(data);
    if (!stripped) {
      return;
    }

    const combined = (this.lineBuffers.get(botId) ?? '') + stripped;
    const normalized = combined.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = normalized.split('\n');
    const remainder = parts.pop() ?? '';

    this.lineBuffers.set(
      botId,
      remainder.length > MAX_LINE_BUFFER_CHARS
        ? remainder.slice(-MAX_LINE_BUFFER_CHARS)
        : remainder
    );

    if (parts.length === 0) {
      return;
    }

    const sourceBot = this.botStore.getBot(botId);
    if (!sourceBot) {
      return;
    }

    const knownHandles = this.botStore.listBots().map((bot) => bot.name);
    for (const line of parts) {
      const directive = parseHandoffDirectiveFromLine(line, knownHandles, sourceBot.name);
      if (!directive) {
        continue;
      }

      if (this.isDuplicateWithinCooldown(botId, directive.toBotHandle, directive.action)) {
        continue;
      }

      this.log?.(
        `[Handoff] Diretiva detectada na saída de ${sourceBot.name}: ${directive.toBotHandle} "${directive.action.slice(0, 80)}"`
      );
      void this.dispatchHandoff({
        fromBotId: botId,
        toBotHandle: directive.toBotHandle,
        action: directive.action,
        source: 'auto',
      }).then((result) => {
        if (!result.ok && result.error) {
          this.log?.(`[Handoff] Diretiva de ${sourceBot.name} não entregue: ${result.error}`);
        }
      });
    }
  }

  private isDuplicateWithinCooldown(
    fromBotId: string,
    toBotHandle: string,
    action: string
  ): boolean {
    const timestamp = this.now();

    // Prune expired dedupe records
    for (const [key, seenAt] of this.dedupeHashes.entries()) {
      if (timestamp - seenAt > this.dedupeWindowMs) {
        this.dedupeHashes.delete(key);
      }
    }

    const digest = crypto
      .createHash('sha256')
      .update(`${fromBotId}|${toBotHandle.toLowerCase()}|${action.toLowerCase()}`)
      .digest('hex');

    const lastSeen = this.dedupeHashes.get(digest);
    if (lastSeen !== undefined && timestamp - lastSeen <= this.dedupeWindowMs) {
      return true;
    }

    this.dedupeHashes.set(digest, timestamp);
    return false;
  }

  private pushRecentHandoff(event: HandoffEvent): void {
    this.recentHandoffs.unshift(event);
    if (this.recentHandoffs.length > this.maxRecentHandoffs) {
      this.recentHandoffs.length = this.maxRecentHandoffs;
    }
  }

  private async safeAppendLog(event: HandoffEvent): Promise<void> {
    try {
      await this.memoryService.appendHandoffLog(formatHandoffLogEntry(event));
    } catch {
      // Never abort handoff execution if workspace memory cannot be written
    }
  }

  private emitHandoff(event: HandoffEvent, turnLock: TurnLockState): void {
    if (this.disposed) {
      return;
    }
    this.handoffEventEmitter.fire({ event, turnLock });
    this.turnLockEmitter.fire(turnLock);
  }
}
