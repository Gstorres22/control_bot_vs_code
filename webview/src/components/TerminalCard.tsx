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
  type QuickAction,
} from '@shared/types';

export interface PtyStreamBus {
  subscribeData: (botId: string, listener: (chunk: string) => void) => () => void;
  subscribeClear: (botId: string, listener: () => void) => () => void;
  getBufferedData: (botId: string) => string[];
}

export interface TerminalCardProps {
  session: BotSessionSnapshot;
  provider?: CliProviderInfo;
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

  // Keep latest callbacks in refs so the xterm instance never tears down on re-render
  const onInputRef = useRef(onInput);
  const onResizeRef = useRef(onResize);
  onInputRef.current = onInput;
  onResizeRef.current = onResize;

  const isRunning = session.state !== 'stopped' && session.state !== 'error';

  const fitAndNotify = () => {
    const host = hostRef.current;
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (!host || !term || !fitAddon) {
      return;
    }
    if (host.clientWidth < 24 || host.clientHeight < 24) {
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
      // Ignore fit errors while panel is animating or collapsed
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
      lineHeight: 1.28,
      scrollback: 5000,
      convertEol: false,
      macOptionIsMeta: true,
      theme: {
        background: '#080a0f',
        foreground: '#e2e8f0',
        cursor: session.config.accentColor || '#38bdf8',
        cursorAccent: '#080a0f',
        selectionBackground: 'rgba(56, 189, 248, 0.28)',
        black: '#0f172a',
        red: '#f43f5e',
        green: '#34d399',
        yellow: '#f59e0b',
        blue: '#38bdf8',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e2e8f0',
        brightBlack: '#64748b',
        brightRed: '#fb7185',
        brightGreen: '#6ee7b7',
        brightYellow: '#fcd34d',
        brightBlue: '#7dd3fc',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f8fafc',
      },
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(host);

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    // Replay any buffered PTY chunks received prior to mount
    const buffered = ptyBus.getBufferedData(botId);
    for (const chunk of buffered) {
      term.write(chunk);
    }

    const dataDisp = term.onData((data) => {
      onInputRef.current(botId, data);
    });

    const unsubData = ptyBus.subscribeData(botId, (chunk) => {
      term.write(chunk);
    });

    const unsubClear = ptyBus.subscribeClear(botId, () => {
      term.clear();
    });

    let rafId = window.requestAnimationFrame(() => {
      fitAndNotify();
    });

    const ro = new ResizeObserver(() => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        fitAndNotify();
      });
    });
    ro.observe(host);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      unsubData();
      unsubClear();
      dataDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      lastSizeRef.current = { cols: 0, rows: 0 };
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, ptyBus]);

  // Update xterm cursor color smoothly if user edits bot accent color
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = {
        ...termRef.current.options.theme,
        cursor: session.config.accentColor || '#38bdf8',
      };
    }
  }, [session.config.accentColor]);

  // Refit terminal when switching between Focus Mode and Split Grid
  useEffect(() => {
    if (!isVisible) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      fitAndNotify();
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible]);

  // Focus terminal & scroll card into view only when explicitly requested via stage click
  useEffect(() => {
    if (!isFocused || !isVisible || focusRequestSeq === 0) {
      return;
    }
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    termRef.current?.focus();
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
    const cols = termRef.current?.cols || 100;
    const rows = termRef.current?.rows || 28;
    onStart(botId, cols, rows);
    termRef.current?.focus();
  };

  const handleRestartClick = () => {
    const cols = termRef.current?.cols || 100;
    const rows = termRef.current?.rows || 28;
    onRestart(botId, cols, rows);
    termRef.current?.focus();
  };

  const handleDirectPromptResponse = (answer: string) => {
    onInput(botId, answer);
    termRef.current?.focus();
  };

  return (
    <section
      ref={cardRef}
      className={`terminal-card state-${session.state} ${isFocused ? 'is-focused' : ''} ${
        isHandoffTarget ? 'is-handoff-target' : ''
      } ${!isVisible ? 'is-hidden' : ''}`}
      style={{ '--bot-accent': session.config.accentColor } as React.CSSProperties}
      onMouseDown={() => onFocusCard(botId)}
      aria-label={`Terminal nativo de ${session.config.name}`}
    >
      {/* Compact Card Header */}
      <div className="terminal-card-header">
        <div className="terminal-card-identity">
          <span className={`status-dot state-${session.state}`} />
          <span className="bot-handle">{session.config.name}</span>
          <span
            className={`cli-badge cli-${session.config.cliProvider}`}
            title={
              provider?.resolvedPath
                ? `${provider.displayName} · ${provider.resolvedPath}`
                : session.config.cliProvider
            }
          >
            {session.config.cliProvider}
          </span>
          {session.config.flags && (
            <span
              className="terminal-flags-pill"
              title={`Flags de inicialização: ${session.config.flags}`}
            >
              {session.config.flags}
            </span>
          )}
          {session.pid && (
            <span className="terminal-pid-pill" title={`PID do processo PTY: ${session.pid}`}>
              PID {session.pid}
            </span>
          )}
        </div>

        <div className="terminal-card-controls">
          {!isRunning ? (
            <button
              type="button"
              className="btn-icon"
              onClick={handleStartClick}
              disabled={!session.cliAvailable}
              title={
                session.cliAvailable
                  ? 'Iniciar sessão PTY nativa'
                  : `CLI "${session.config.cliProvider}" não disponível no PATH`
              }
              aria-label={`Iniciar ${session.config.name}`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
                <path d="M4.2 2.8a.8.8 0 0 1 1.22-.68l8.1 5.2a.8.8 0 0 1 0 1.36l-8.1 5.2A.8.8 0 0 1 4.2 13.2V2.8Z" />
              </svg>
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn-icon"
                onClick={handleRestartClick}
                title="Reiniciar sessão PTY"
                aria-label={`Reiniciar ${session.config.name}`}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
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
                title="Encerrar sessão PTY e finalizar processos filhos"
                aria-label={`Parar ${session.config.name}`}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                  <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" />
                </svg>
              </button>
            </>
          )}

          <button
            type="button"
            className="btn-icon"
            onClick={() => onEditBot(botId)}
            title={`Editar configurações de ${session.config.name}`}
            aria-label={`Editar ${session.config.name}`}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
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
      </div>

      {/* Quick Actions Injection Strip */}
      <div className="quick-actions-bar" role="toolbar" aria-label="Ações rápidas PTY">
        <span className="quick-actions-label">Ações</span>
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
          title={`Reinjetar papel do bot e diretiva obrigatória: "${BOOTSTRAP_MEMORY_DIRECTIVE}"`}
          onClick={() => {
            onBootstrap(botId);
            termRef.current?.focus();
          }}
        >
          Bootstrap
        </button>
      </div>

      {/* Contextual State Notice Strips (non-intrusive, zero chat rewriting) */}
      {session.state === 'waiting_input' && (
        <div className="terminal-notice-strip is-waiting">
          <span
            className="terminal-notice-text"
            title={session.waitingReason ?? 'Aguardando confirmação interativa no terminal'}
          >
            ? Aguardando input: {session.waitingReason ?? 'Confirme no terminal [y/n]'}
          </span>
          <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
            <button
              type="button"
              className="quick-action-btn"
              onClick={() => handleDirectPromptResponse('y')}
              title="Enviar 'y' diretamente ao PTY"
            >
              y
            </button>
            <button
              type="button"
              className="quick-action-btn is-danger"
              onClick={() => handleDirectPromptResponse('n')}
              title="Enviar 'n' diretamente ao PTY"
            >
              n
            </button>
          </div>
        </div>
      )}

      {session.state === 'handoff' && session.handoffTargetName && (
        <div className="terminal-notice-strip is-handoff">
          <span className="terminal-notice-text">
            ⚡ Handoff lacônico enviado para {session.handoffTargetName} via .memoria/handoffs.log
          </span>
        </div>
      )}

      {session.state === 'error' && (
        <div className="terminal-notice-strip is-error">
          <span className="terminal-notice-text" title={session.errorMessage}>
            ✕ {session.errorMessage ?? 'Erro ao iniciar processo PTY.'}
          </span>
          {session.cliAvailable && (
            <button type="button" className="quick-action-btn" onClick={handleStartClick}>
              Tentar novamente
            </button>
          )}
        </div>
      )}

      {session.state === 'stopped' && (
        <div className="terminal-notice-strip is-stopped">
          <span className="terminal-notice-text">
            {session.cliAvailable
              ? 'Sessão parada — clique em Iniciar para abrir o terminal PTY nativo.'
              : `CLI "${session.config.cliProvider}" não detectado no PATH.`}
          </span>
          {session.cliAvailable && (
            <button type="button" className="quick-action-btn" onClick={handleStartClick}>
              ▶ Iniciar PTY
            </button>
          )}
        </div>
      )}

      {/* 100% Native xterm.js PTY Container */}
      <div className="terminal-viewport-wrap" onClick={() => termRef.current?.focus()}>
        <div ref={hostRef} className="terminal-xterm-host" />
      </div>
    </section>
  );
};
