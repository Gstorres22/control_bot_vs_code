import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_HANDOFF_CONFIG,
  type BotCreateInput,
  type BotUpdateInput,
  type ExtToWebviewMessage,
  type HubLayoutMode,
  type HubStateSnapshot,
  type MemoryFileName,
  type QuickAction,
} from '@shared/types';
import {
  getPersistedState,
  postMessage,
  setPersistedState,
  subscribeMessages,
} from './vscodeApi';
import { BotAvatar } from './components/BotAvatar';
import { BotStageHeader } from './components/BotStageHeader';
import { TerminalCard, type PtyStreamBus } from './components/TerminalCard';
import { HandoffBar } from './components/HandoffBar';
import { BotManagerModal } from './components/BotManagerModal';
import { MemoryDrawer } from './components/MemoryDrawer';

interface PersistedUiState {
  layoutMode?: HubLayoutMode;
  focusedBotId?: string | null;
}

interface ToastNotification {
  id: string;
  level: 'info' | 'warning' | 'error';
  message: string;
}

interface PtyRingBuffer {
  chunks: string[];
  totalChars: number;
}

const MAX_BUFFER_CHARS_PER_BOT = 120_000;

const INITIAL_HUB_STATE: HubStateSnapshot = {
  workspaceName: '',
  providers: [],
  sessions: [],
  handoffConfig: { ...DEFAULT_HANDOFF_CONFIG },
  turnLock: {
    chainDepth: 0,
    maxChainedHandoffs: DEFAULT_HANDOFF_CONFIG.maxChainedHandoffs,
    locked: false,
  },
  recentHandoffs: [],
  memory: {
    initialized: false,
    contextoGeral: '',
    handoffsLog: '',
    pendencias: '',
    gitExcluded: false,
    updatedAt: 0,
  },
};

export const App: React.FC = () => {
  const persisted = useMemo(() => getPersistedState<PersistedUiState>(), []);

  const [hubState, setHubState] = useState<HubStateSnapshot>(INITIAL_HUB_STATE);
  const [layoutMode, setLayoutMode] = useState<HubLayoutMode>(() => {
    if (persisted?.layoutMode === 'focus' || persisted?.layoutMode === 'split') {
      return persisted.layoutMode;
    }
    return typeof window !== 'undefined' && window.innerWidth < 880 ? 'focus' : 'split';
  });
  const [focusedBotId, setFocusedBotId] = useState<string | null>(
    persisted?.focusedBotId ?? null,
  );
  const [focusRequestSeq, setFocusRequestSeq] = useState<number>(0);

  const [isBotManagerOpen, setIsBotManagerOpen] = useState<boolean>(false);
  const [botManagerMode, setBotManagerMode] = useState<'list' | 'create' | 'edit'>('list');
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [isMemoryDrawerOpen, setIsMemoryDrawerOpen] = useState<boolean>(false);
  const [toasts, setToasts] = useState<ToastNotification[]>([]);

  // Imperative PTY streaming bus (bypasses React state for 60fps xterm TUI rendering)
  const dataListenersRef = useRef<Map<string, Set<(chunk: string) => void>>>(new Map());
  const clearListenersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const buffersRef = useRef<Map<string, PtyRingBuffer>>(new Map());

  const ptyBus = useMemo<PtyStreamBus>(
    () => ({
      subscribeData(botId, listener) {
        let set = dataListenersRef.current.get(botId);
        if (!set) {
          set = new Set();
          dataListenersRef.current.set(botId, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
          if (set && set.size === 0) {
            dataListenersRef.current.delete(botId);
          }
        };
      },
      subscribeClear(botId, listener) {
        let set = clearListenersRef.current.get(botId);
        if (!set) {
          set = new Set();
          clearListenersRef.current.set(botId, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
          if (set && set.size === 0) {
            clearListenersRef.current.delete(botId);
          }
        };
      },
      getBufferedData(botId) {
        return buffersRef.current.get(botId)?.chunks ?? [];
      },
    }),
    [],
  );

  const pushPtyChunk = useCallback((botId: string, chunk: string) => {
    let entry = buffersRef.current.get(botId);
    if (!entry) {
      entry = { chunks: [], totalChars: 0 };
      buffersRef.current.set(botId, entry);
    }
    entry.chunks.push(chunk);
    entry.totalChars += chunk.length;
    while (entry.totalChars > MAX_BUFFER_CHARS_PER_BOT && entry.chunks.length > 1) {
      const shifted = entry.chunks.shift();
      if (shifted) {
        entry.totalChars -= shifted.length;
      }
    }
    dataListenersRef.current.get(botId)?.forEach((fn) => fn(chunk));
  }, []);

  const clearPtyBuffer = useCallback((botId: string) => {
    buffersRef.current.delete(botId);
    clearListenersRef.current.get(botId)?.forEach((fn) => fn());
  }, []);

  const pushToast = useCallback(
    (level: 'info' | 'warning' | 'error', message: string) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, level, message }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4800);
    },
    [],
  );

  // Persist UI preferences
  useEffect(() => {
    setPersistedState<PersistedUiState>({ layoutMode, focusedBotId });
  }, [layoutMode, focusedBotId]);

  // Subscribe to Extension Host (or standalone mock) messages and signal ready
  useEffect(() => {
    const unsubscribe = subscribeMessages((msg: ExtToWebviewMessage) => {
      switch (msg.type) {
        case 'hub:state': {
          setHubState(msg.state);
          setFocusedBotId((prev) => {
            if (prev && msg.state.sessions.some((s) => s.config.id === prev)) {
              return prev;
            }
            return msg.state.sessions[0]?.config.id ?? null;
          });
          break;
        }

        case 'cli:discovered': {
          setHubState((prev) => {
            const availMap = new Map(msg.providers.map((p) => [p.id, p.available]));
            return {
              ...prev,
              providers: msg.providers,
              sessions: prev.sessions.map((s) => ({
                ...s,
                cliAvailable: availMap.get(s.config.cliProvider) ?? s.cliAvailable,
              })),
            };
          });
          break;
        }

        case 'bot:sessionUpdate': {
          setHubState((prev) => {
            const idx = prev.sessions.findIndex((s) => s.config.id === msg.session.config.id);
            const nextSessions =
              idx === -1
                ? [...prev.sessions, msg.session]
                : prev.sessions.map((s, i) => (i === idx ? msg.session : s));
            return { ...prev, sessions: nextSessions };
          });
          break;
        }

        case 'bot:sessionsSync': {
          const validIds = new Set(msg.sessions.map((s) => s.config.id));
          for (const key of Array.from(buffersRef.current.keys())) {
            if (!validIds.has(key)) {
              buffersRef.current.delete(key);
            }
          }
          setHubState((prev) => ({ ...prev, sessions: msg.sessions }));
          setFocusedBotId((prev) => {
            if (prev && msg.sessions.some((s) => s.config.id === prev)) {
              return prev;
            }
            return msg.sessions[0]?.config.id ?? null;
          });
          break;
        }

        case 'pty:data': {
          pushPtyChunk(msg.botId, msg.data);
          break;
        }

        case 'pty:clear': {
          clearPtyBuffer(msg.botId);
          break;
        }

        case 'pty:exit': {
          if (msg.exitCode !== 0) {
            pushPtyChunk(
              msg.botId,
              `\r\n\x1b[33m[pty] Processo encerrado (exit code ${msg.exitCode}${
                msg.signal ? `, signal ${msg.signal}` : ''
              }).\x1b[0m\r\n`,
            );
          }
          break;
        }

        case 'handoff:event': {
          setHubState((prev) => ({
            ...prev,
            turnLock: msg.turnLock,
            recentHandoffs: [msg.event, ...prev.recentHandoffs].slice(0, 30),
          }));
          break;
        }

        case 'handoff:turnLockUpdate': {
          setHubState((prev) => ({ ...prev, turnLock: msg.turnLock }));
          break;
        }

        case 'memory:update': {
          setHubState((prev) => ({ ...prev, memory: msg.memory }));
          break;
        }

        case 'ui:notification': {
          pushToast(msg.level, msg.message);
          break;
        }
      }
    });

    postMessage({ type: 'hub:ready' });
    return unsubscribe;
  }, [pushPtyChunk, clearPtyBuffer, pushToast]);

  const activeBotId = useMemo(() => {
    if (focusedBotId && hubState.sessions.some((s) => s.config.id === focusedBotId)) {
      return focusedBotId;
    }
    return hubState.sessions[0]?.config.id ?? null;
  }, [focusedBotId, hubState.sessions]);

  const activeHandoffTargetId = useMemo(() => {
    const handingOff = hubState.sessions.find(
      (s) => s.state === 'handoff' && Boolean(s.handoffTargetId),
    );
    return handingOff?.handoffTargetId ?? null;
  }, [hubState.sessions]);

  const providersById = useMemo(
    () => new Map(hubState.providers.map((p) => [p.id, p])),
    [hubState.providers],
  );

  // Handlers
  const handleSelectBotFromStage = useCallback((botId: string) => {
    setFocusedBotId(botId);
    setFocusRequestSeq((n) => n + 1);
  }, []);

  const handleFocusCard = useCallback((botId: string) => {
    setFocusedBotId(botId);
  }, []);

  const handleOpenBotManager = useCallback((mode: 'list' | 'create', editId: string | null = null) => {
    setBotManagerMode(editId ? 'edit' : mode);
    setEditingBotId(editId);
    setIsBotManagerOpen(true);
  }, []);

  const handlePtyInput = useCallback((botId: string, data: string) => {
    postMessage({ type: 'pty:input', botId, data });
  }, []);

  const handlePtyResize = useCallback((botId: string, cols: number, rows: number) => {
    postMessage({ type: 'pty:resize', botId, cols, rows });
  }, []);

  const handleQuickAction = useCallback((botId: string, action: QuickAction) => {
    postMessage({
      type: 'pty:quickAction',
      botId,
      actionId: action.id,
      input: action.input,
    });
  }, []);

  const handleBootstrap = useCallback((botId: string) => {
    postMessage({ type: 'bot:bootstrap', botId });
  }, []);

  const handleStartBot = useCallback((botId: string, cols?: number, rows?: number) => {
    postMessage({ type: 'bot:start', botId, cols, rows });
  }, []);

  const handleStopBot = useCallback((botId: string) => {
    postMessage({ type: 'bot:stop', botId });
  }, []);

  const handleRestartBot = useCallback((botId: string, cols?: number, rows?: number) => {
    postMessage({ type: 'bot:restart', botId, cols, rows });
  }, []);

  const handleCreateBot = useCallback((bot: BotCreateInput) => {
    postMessage({ type: 'bot:create', bot });
  }, []);

  const handleUpdateBot = useCallback((bot: BotUpdateInput) => {
    postMessage({ type: 'bot:update', bot });
  }, []);

  const handleDeleteBot = useCallback((botId: string) => {
    postMessage({ type: 'bot:delete', botId });
  }, []);

  const handleRefreshClis = useCallback(() => {
    postMessage({ type: 'cli:refresh' });
  }, []);

  const handleDispatchHandoff = useCallback(
    (payload: { fromBotId?: string; toBotId: string; action: string }) => {
      postMessage({
        type: 'handoff:dispatch',
        fromBotId: payload.fromBotId,
        toBotId: payload.toBotId,
        action: payload.action,
      });
    },
    [],
  );

  const handleApprovePending = useCallback(() => {
    postMessage({ type: 'handoff:approvePending' });
  }, []);

  const handleResetTurnLock = useCallback(() => {
    postMessage({ type: 'handoff:resetTurnLock' });
  }, []);

  const handleToggleAutoDetect = useCallback((enabled: boolean) => {
    postMessage({
      type: 'handoff:updateConfig',
      config: { autoDetectInPty: enabled },
    });
  }, []);

  const handleRefreshMemory = useCallback(() => {
    postMessage({ type: 'memory:refresh' });
  }, []);

  const handleSaveMemoryFile = useCallback((file: MemoryFileName, content: string) => {
    postMessage({ type: 'memory:saveFile', file, content });
  }, []);

  const handleOpenMemoryInEditor = useCallback((file: MemoryFileName) => {
    postMessage({ type: 'memory:openInEditor', file });
  }, []);

  const availableCliCount = hubState.providers.filter((p) => p.available).length;

  return (
    <div className="hub-shell">
      {/* Top Grok Bot Stage + Controls */}
      <BotStageHeader
        workspaceName={hubState.workspaceName}
        providers={hubState.providers}
        sessions={hubState.sessions}
        focusedBotId={activeBotId}
        layoutMode={layoutMode}
        turnLock={hubState.turnLock}
        memory={hubState.memory}
        isMemoryDrawerOpen={isMemoryDrawerOpen}
        onSelectBot={handleSelectBotFromStage}
        onChangeLayout={setLayoutMode}
        onOpenBotManager={(mode) => handleOpenBotManager(mode, null)}
        onToggleMemoryDrawer={() => setIsMemoryDrawerOpen((prev) => !prev)}
        onResetTurnLock={handleResetTurnLock}
      />

      {/* Native xterm.js Terminal Arena */}
      <main className={`terminal-arena layout-${layoutMode}`}>
        {hubState.sessions.length === 0 ? (
          <div className="empty-hub-state">
            <BotAvatar
              preset="grok-orb"
              accentColor="#38bdf8"
              state="idle"
              size={84}
              label="Multi-CLI Bot Hub"
            />
            <h1 className="empty-hub-title">Nenhum Grok Bot configurado ainda</h1>
            <p className="empty-hub-desc">
              Crie bots com CLIs detectados no seu sistema ({availableCliCount} de{' '}
              {hubState.providers.length} disponíveis) para rodar terminais PTY nativos lado a lado com
              memória compartilhada <code style={{ fontFamily: 'var(--font-mono)' }}>.memoria/</code> e
              handoffs lacônicos.
            </p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <button
                type="button"
                className="btn-primary"
                onClick={() => handleOpenBotManager('create', null)}
              >
                + Criar Primeiro Bot
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => handleOpenBotManager('list', null)}
              >
                Ver CLIs Detectados
              </button>
            </div>
          </div>
        ) : (
          hubState.sessions.map((session) => {
            const isFocused = session.config.id === activeBotId;
            const isVisible = layoutMode === 'split' || isFocused;
            return (
              <TerminalCard
                key={session.config.id}
                session={session}
                provider={providersById.get(session.config.cliProvider)}
                isVisible={isVisible}
                isFocused={isFocused}
                isHandoffTarget={activeHandoffTargetId === session.config.id}
                focusRequestSeq={focusRequestSeq}
                ptyBus={ptyBus}
                onFocusCard={handleFocusCard}
                onInput={handlePtyInput}
                onResize={handlePtyResize}
                onQuickAction={handleQuickAction}
                onBootstrap={handleBootstrap}
                onStart={handleStartBot}
                onStop={handleStopBot}
                onRestart={handleRestartBot}
                onEditBot={(id) => handleOpenBotManager('list', id)}
              />
            );
          })
        )}
      </main>

      {/* Laconic Handoff Bar + Turn Lock Banner */}
      <HandoffBar
        sessions={hubState.sessions}
        handoffConfig={hubState.handoffConfig}
        turnLock={hubState.turnLock}
        recentHandoffs={hubState.recentHandoffs}
        onDispatchHandoff={handleDispatchHandoff}
        onApprovePending={handleApprovePending}
        onResetTurnLock={handleResetTurnLock}
        onToggleAutoDetect={handleToggleAutoDetect}
      />

      {/* CLI Auto-Discovery & Bot CRUD Modal */}
      <BotManagerModal
        isOpen={isBotManagerOpen}
        initialMode={botManagerMode}
        initialEditBotId={editingBotId}
        providers={hubState.providers}
        sessions={hubState.sessions}
        onClose={() => setIsBotManagerOpen(false)}
        onRefreshClis={handleRefreshClis}
        onCreateBot={handleCreateBot}
        onUpdateBot={handleUpdateBot}
        onDeleteBot={handleDeleteBot}
        onStartBot={(id) => handleStartBot(id)}
      />

      {/* .memoria/ Live Slide-Over Drawer */}
      <MemoryDrawer
        isOpen={isMemoryDrawerOpen}
        memory={hubState.memory}
        onClose={() => setIsMemoryDrawerOpen(false)}
        onRefresh={handleRefreshMemory}
        onSaveFile={handleSaveMemoryFile}
        onOpenInEditor={handleOpenMemoryInEditor}
      />

      {/* Floating Toast Notifications */}
      {toasts.length > 0 && (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast-item level-${toast.level}`}>
              <span>{toast.message}</span>
              <button
                type="button"
                className="btn-icon"
                style={{ width: 20, height: 20 }}
                onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
                aria-label="Dispensar notificação"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
