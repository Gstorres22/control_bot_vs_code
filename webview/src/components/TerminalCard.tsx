import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import {
  BOOTSTRAP_MEMORY_DIRECTIVE,
  DEFAULT_QUICK_ACTIONS,
  type BotSessionSnapshot,
  type CliProviderInfo,
  type HubLayoutMode,
  type QuickAction,
} from '@shared/types';
import { BotAvatar } from './BotAvatar';

export interface PtyStreamBus {
  subscribeData: (botId: string, listener: (chunk: string) => void) => () => void;
  subscribeClear: (botId: string, listener: () => void) => () => void;
  subscribeScrollBottom: (botId: string, listener: () => void) => () => void;
  getBufferedData: (botId: string) => string[];
}

export interface TerminalCardProps {
  session: BotSessionSnapshot;
  provider?: CliProviderInfo;
  layoutMode: HubLayoutMode;
  isVisible: boolean;
  isFocused: boolean;
  isHandoffTarget: boolean;
  focusRequestSeq: number;
  ptyBus: PtyStreamBus;
  onFocusCard: (botId: string) => void;
  onInput: (botId: string, data: string) => void;
  onResize: (botId: string, cols: number, rows: number) => void;
  onQuickAction: (botId: string, action: QuickAction) => void;
  onBootstrap: (botId: string) => void;
  onStart: (botId: string, cols?: number, rows?: number) => void;
  onStop: (botId: string) => void;
  onRestart: (botId: string, cols?: number, rows?: number) => void;
  onEditBot: (botId: string) => void;
}

export const TerminalCard: React.FC<TerminalCardProps> = ({
  session,
  provider,
  layoutMode,
  isVisible,
  isFocused,
  isHandoffTarget,
  focusRequestSeq,
  ptyBus,
  onFocusCard,
  onInput,
  onResize,
  onQuickAction,
  onBootstrap,
  onStart,
  onStop,
  onRestart,
  onEditBot,
}) => {
  const botId = session.config.id;
  const cardRef = useRef<HTMLElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

  const onInputRef = useRef(onInput);
  const onResizeRef = useRef(onResize);
  onInputRef.current = onInput;
  onResizeRef.current = onResize;

  const isRunning = session.state !== 'stopped' && session.state !== 'error';
  const isCopilotLm = provider?.transport === 'vscode-lm' || session.config.cliProvider === 'copilot';
  const showCardHeader = layoutMode !== 'focus';

  const fitAndNotify = () => {
    const host = hostRef.current;
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (!host || !term || !fitAddon) {
      return;
    }
    if (host.clientWidth <= 16 || host.clientHeight <= 16) {
      return;
    }
    try {
      fitAddon.fit();
      const { cols, rows } = term;
      if (
        cols > 0 &&
        rows > 0 &&
        (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows)
      ) {
        lastSizeRef.current = { cols, rows };
        onResizeRef.current(botId, cols, rows);
      }
    } catch {
      // Ignore fit errors while container is hidden or animating
    }
  };

  // Mount native xterm.js once per bot session; stays mounted across layout switches!
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: "'Cascadia Code', 'JetBrains Mono', 'Fira Code', Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 1.32,
      scrollback: 5000,
      convertEol: false,
      macOptionIsMeta: true,
      theme: {
        background: '#141417',
        foreground: '#e4e4e7',
        cursor: session.config.accentColor || '#ff6b1a',
        cursorAccent: '#141417',
        selectionBackground: 'rgba(255, 255, 255, 0.2)',
        black: '#18181b',
        red: '#ff4d6d',
        green: '#22c55e',
        yellow: '#f59e0b',
        blue: '#38bdf8',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e4e4e7',
        brightBlack: '#71717a',
        brightRed: '#fb7185',
        brightGreen: '#4ade80',
        brightYellow: '#fcd34d',
        brightBlue: '#7dd3fc',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#fafafa',
      },
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(host);

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const buffered = ptyBus.getBufferedData(botId);
    for (const chunk of buffered) {
      term.write(chunk);
    }

    const dataDisp = term.onData((data) => {
      onInputRef.current(botId, data);
    });

    const unsubData = ptyBus.subscribeData(botId, (chunk) => {
      term.write(chunk, () => {
        term.scrollToBottom();
      });
    });

    const unsubClear = ptyBus.subscribeClear(botId, () => {
      term.clear();
    });

    const unsubScroll = ptyBus.subscribeScrollBottom(botId, () => {
      term.scrollToBottom();
    });

    let rafId = window.requestAnimationFrame(() => {
      fitAndNotify();
    });
    const settleTimer = window.setTimeout(() => {
      fitAndNotify();
    }, 90);

    const ro = new ResizeObserver(() => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        fitAndNotify();
      });
    });
    ro.observe(host);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      ro.disconnect();
      unsubData();
      unsubClear();
      unsubScroll();
      dataDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      lastSizeRef.current = { cols: 0, rows: 0 };
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, ptyBus]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = {
        ...termRef.current.options.theme,
        cursor: session.config.accentColor || '#ff6b1a',
      };
    }
  }, [session.config.accentColor]);

  // Refit cleanly whenever visibility or layoutMode changes
  useEffect(() => {
    if (!isVisible) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      fitAndNotify();
    });
    const timer = window.setTimeout(() => {
      fitAndNotify();
    }, 80);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, layoutMode]);

  useEffect(() => {
    if (!isFocused || !isVisible || focusRequestSeq === 0) {
      return;
    }
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [isFocused, isVisible, focusRequestSeq]);

  const quickActions: readonly QuickAction[] =
    session.config.quickActions && session.config.quickActions.length > 0
      ? session.config.quickActions
      : provider?.defaultQuickActions && provider.defaultQuickActions.length > 0
        ? provider.defaultQuickActions
        : DEFAULT_QUICK_ACTIONS;

  const handleQuickActionClick = (action: QuickAction) => {
    onQuickAction(botId, action);
    termRef.current?.focus();
  };

  const handleStartClick = () => {
    const cols = termRef.current?.cols || 80;
    const rows = termRef.current?.rows || 26;
    onStart(botId, cols, rows);
    termRef.current?.focus();
  };

  const handleRestartClick = () => {
    const cols = termRef.current?.cols || 80;
    const rows = termRef.current?.rows || 26;
    onRestart(botId, cols, rows);
    termRef.current?.focus();
  };

  const renderSessionControls = () => (
    <div className="terminal-card-controls">
      {!isRunning ? (
        <button
          type="button"
          className="btn-icon"
          onClick={handleStartClick}
          disabled={!session.cliAvailable}
          title={
            session.cliAvailable
              ? 'Iniciar sessão'
              : isCopilotLm
                ? 'Instale a extensão GitHub Copilot Chat no VS Code'
                : `CLI "${session.config.cliProvider}" não disponível no PATH`
          }
          aria-label={`Iniciar ${session.config.name}`}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M4.2 2.8a.8.8 0 0 1 1.22-.68l8.1 5.2a.8.8 0 0 1 0 1.36l-8.1 5.2A.8.8 0 0 1 4.2 13.2V2.8Z" />
          </svg>
        </button>
      ) : (
        <>
          <button
            type="button"
            className="btn-icon"
            onClick={handleRestartClick}
            title="Reiniciar sessão"
            aria-label={`Reiniciar ${session.config.name}`}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
              <path
                d="M13 8a5 5 0 1 1-1.46-3.54L13 6V2.5M13 6H9.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={() => onStop(botId)}
            title="Parar sessão e encerrar processos filhos"
            aria-label={`Parar ${session.config.name}`}
          >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
              <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" />
            </svg>
          </button>
        </>
      )}

      <button
        type="button"
        className="btn-icon"
        onClick={() => onEditBot(botId)}
        title={`Editar ${session.config.name}`}
        aria-label={`Editar ${session.config.name}`}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
          <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );

  return (
    <section
      ref={cardRef}
      className={`terminal-card state-${session.state} ${isFocused ? 'is-focused' : ''} ${
        isHandoffTarget ? 'is-handoff-target' : ''
      } ${!isVisible ? 'is-hidden' : ''}`}
      style={{ '--bot-accent': session.config.accentColor } as React.CSSProperties}
      onMouseDown={() => onFocusCard(botId)}
      aria-label={`Terminal de ${session.config.name}`}
    >
      {/* Multi-bot header (shown in Stack & Split modes; hidden in Focus mode to keep sidebar ultra-clean) */}
      {showCardHeader && (
        <div className="terminal-card-header">
          <div className="terminal-card-identity">
            <BotAvatar
              preset={session.config.avatar}
              accentColor={session.config.accentColor}
              state={session.state}
              size={20}
              showStateBadge={false}
            />
            <span className="bot-handle">{session.config.name}</span>
            <span className={`cli-badge cli-${session.config.cliProvider}`}>
              {isCopilotLm ? 'COPILOT EXT' : session.config.cliProvider}
            </span>
            {session.activeModel && (
              <span className="terminal-model-pill">{session.activeModel}</span>
            )}
            {session.config.flags && !isCopilotLm && (
              <span className="terminal-flags-pill" title={session.config.flags}>
                {session.config.flags}
              </span>
            )}
          </div>
          {renderSessionControls()}
        </div>
      )}

      {/* Slim Quick Actions + Session Controls Strip */}
      <div className="quick-actions-bar" role="toolbar" aria-label="Ações rápidas">
        {quickActions.map((action) => (
          <button
            key={action.id}
            type="button"
            className={`quick-action-btn ${action.id === 'ctrl-c' ? 'is-danger' : ''}`}
            disabled={!isRunning}
            title={action.description}
            onClick={() => handleQuickActionClick(action)}
          >
            {action.label}
          </button>
        ))}

        <button
          type="button"
          className="quick-action-btn is-bootstrap"
          disabled={!isRunning}
          title={`Reinjetar papel + diretiva: "${BOOTSTRAP_MEMORY_DIRECTIVE}"`}
          onClick={() => {
            onBootstrap(botId);
            termRef.current?.focus();
          }}
        >
          Bootstrap
        </button>

        {!showCardHeader && (
          <>
            <span className="quick-actions-spacer" />
            {renderSessionControls()}
          </>
        )}
      </div>

      {/* Contextual Strips (waiting_input, error, stopped) */}
      {session.state === 'waiting_input' && (
        <div className="terminal-notice-strip is-waiting">
          <span
            className="terminal-notice-text"
            title={session.waitingReason ?? 'Aguardando você confirmar no terminal'}
          >
            ? Aguardando você: {session.waitingReason ?? 'Confirme no terminal [y/n]'}
          </span>
          <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
            <button
              type="button"
              className="quick-action-btn"
              onClick={() => {
                onInput(botId, 'y');
                termRef.current?.focus();
              }}
              title="Enviar 'y' ao terminal"
            >
              y
            </button>
            <button
              type="button"
              className="quick-action-btn is-danger"
              onClick={() => {
                onInput(botId, 'n');
                termRef.current?.focus();
              }}
              title="Enviar 'n' ao terminal"
            >
              n
            </button>
          </div>
        </div>
      )}

      {session.state === 'error' && (
        <div className="terminal-notice-strip is-error">
          <span className="terminal-notice-text">
            ✕ {session.errorMessage ?? 'Erro ao iniciar sessão.'}
          </span>
          {session.cliAvailable && (
            <button type="button" className="quick-action-btn" onClick={handleStartClick}>
              Tentar Novamente
            </button>
          )}
        </div>
      )}

      {session.state === 'stopped' && (
        <div className="terminal-notice-strip is-stopped">
          <span className="terminal-notice-text">
            {session.cliAvailable
              ? 'Parado — clique em ▶ Ativar ou envie uma mensagem abaixo para iniciar.'
              : isCopilotLm
                ? 'Instale a extensão GitHub Copilot Chat no VS Code.'
                : `CLI "${session.config.cliProvider}" não encontrado no PATH (CMD).`}
          </span>
          {session.cliAvailable && (
            <button type="button" className="quick-action-btn" onClick={handleStartClick}>
              ▶ Ativar
            </button>
          )}
        </div>
      )}

      {/* 100% Native xterm.js Terminal Viewport */}
      <div
        className="terminal-viewport-wrap"
        onClick={() => {
          onFocusCard(botId);
          termRef.current?.focus();
        }}
      >
        <div ref={hostRef} className="terminal-xterm-host" />
      </div>
    </section>
  );
};
