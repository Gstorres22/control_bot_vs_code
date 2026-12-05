import React, { useEffect, useRef, useState } from 'react';
import type {
  BotSessionSnapshot,
  HandoffConfig,
  TurnLockState,
} from '@shared/types';

export interface HandoffBarProps {
  activeSession: BotSessionSnapshot | null;
  sessions: BotSessionSnapshot[];
  handoffConfig: HandoffConfig;
  turnLock: TurnLockState;
  onSendPrompt: (botId: string, prompt: string) => void;
  onSendPromptUnavailable: (session: BotSessionSnapshot) => void;
  onOpenCreateBot: () => void;
  onDispatchHandoff: (payload: {
    fromBotId?: string;
    toBotId: string;
    action: string;
  }) => void;
  onApprovePending: () => void;
  onResetTurnLock: () => void;
  onToggleAutoDetect: (enabled: boolean) => void;
  onOpenMemoryDrawer: () => void;
}

export const HandoffBar: React.FC<HandoffBarProps> = ({
  activeSession,
  sessions,
  handoffConfig,
  turnLock,
  onSendPrompt,
  onSendPromptUnavailable,
  onOpenCreateBot,
  onDispatchHandoff,
  onApprovePending,
  onResetTurnLock,
  onToggleAutoDetect,
  onOpenMemoryDrawer,
}) => {
  const [promptText, setPromptText] = useState<string>('');
  const [isHandoffOpen, setIsHandoffOpen] = useState<boolean>(false);
  const [fromBotId, setFromBotId] = useState<string>('');
  const [toBotId, setToBotId] = useState<string>('');
  const [handoffAction, setHandoffAction] = useState<string>('');
  const lastPromptByBotRef = useRef<Map<string, string>>(new Map());

  // Maintain valid handoff target bot whenever session list updates
  useEffect(() => {
    if (sessions.length === 0) {
      setToBotId('');
      return;
    }
    const stillValid = sessions.some(
      (s) => s.config.id === toBotId && s.config.id !== fromBotId,
    );
    if (!stillValid) {
      const candidate =
        sessions.find((s) => s.config.id !== fromBotId) ?? sessions[0];
      setToBotId(candidate?.config.id ?? '');
    }
  }, [sessions, fromBotId, toBotId]);

  const handlePromptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession) {
      onOpenCreateBot();
      return;
    }
    const trimmed = promptText.trim();
    if (!trimmed) {
      return;
    }
    if (!activeSession.cliAvailable) {
      onSendPromptUnavailable(activeSession);
      return;
    }
    lastPromptByBotRef.current.set(activeSession.config.id, trimmed);
    onSendPrompt(activeSession.config.id, trimmed);
    setPromptText('');
  };

  const handlePromptKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' && promptText === '' && activeSession) {
      const previous = lastPromptByBotRef.current.get(activeSession.config.id);
      if (previous) {
        e.preventDefault();
        setPromptText(previous);
      }
    }
  };

  const handleHandoffSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = handoffAction.trim();
    if (!trimmed || !toBotId) {
      return;
    }
    onDispatchHandoff({
      fromBotId: fromBotId || undefined,
      toBotId,
      action: trimmed,
    });
    setHandoffAction('');
    setIsHandoffOpen(false);
  };

  const pending = turnLock.pendingHandoff;
  const canSendPrompt = !activeSession || promptText.trim().length > 0;
  const canDispatchHandoff =
    sessions.length > 0 && Boolean(toBotId) && handoffAction.trim().length > 0;

  const placeholderText = !activeSession
    ? 'Clique em + para criar seu primeiro bot...'
    : !activeSession.cliAvailable
      ? `Provedor indisponível para ${activeSession.config.name} (envie para ver detalhes)`
      : activeSession.state === 'stopped'
        ? `Mensagem para ativar e conversar com ${activeSession.config.name}...`
        : `Mensagem para ${activeSession.config.name}...`;

  return (
    <footer className="composer-footer">
      {/* Turn Lock Alert Banner (RF05 — always visible when locked) */}
      {(turnLock.locked || pending) && (
        <div className="turn-lock-banner" role="alert">
          <div className="turn-lock-info">
            <div className="turn-lock-icon" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.5" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </div>
            <div className="turn-lock-copy">
              <span className="turn-lock-title">
                Trava de Turnos ({turnLock.chainDepth}/{turnLock.maxChainedHandoffs})
              </span>
              <span className="turn-lock-detail">
                {pending
                  ? `${pending.fromBotName} → ${pending.toBotName}: "${pending.action}"`
                  : 'Limite de handoffs automáticos atingido.'}
              </span>
            </div>
          </div>

          <div className="turn-lock-actions">
            {pending && (
              <button type="button" className="btn-amber" onClick={onApprovePending}>
                Aprovar + Continuar
              </button>
            )}
            <button type="button" className="btn-danger" onClick={onResetTurnLock}>
              Resetar Trava
            </button>
          </div>
        </div>
      )}

      {/* Floating Laconic Handoff & Quick Insert Popover (opened via left '+' button) */}
      {isHandoffOpen && (
        <form className="handoff-popover" onSubmit={handleHandoffSubmit}>
          <div className="handoff-popover-header">
            <span className="handoff-tag">⚡ Enviar Handoff Lacônico (.memoria/handoffs.log)</span>
            <button
              type="button"
              className="btn-icon"
              onClick={() => setIsHandoffOpen(false)}
              aria-label="Fechar handoff"
            >
              ✕
            </button>
          </div>

          <div className="handoff-popover-row">
            <select
              className="handoff-select"
              value={fromBotId}
              onChange={(e) => setFromBotId(e.target.value)}
              aria-label="Origem do handoff"
            >
              <option value="">De: Usuário</option>
              {sessions.map((s) => (
                <option key={s.config.id} value={s.config.id}>
                  De: {s.config.name}
                </option>
              ))}
            </select>

            <span className="handoff-arrow" aria-hidden="true">
              →
            </span>

            <select
              className="handoff-select"
              value={toBotId}
              onChange={(e) => setToBotId(e.target.value)}
              disabled={sessions.length === 0}
              aria-label="Bot destino do handoff"
            >
              {sessions.length === 0 ? (
                <option value="">Sem bots</option>
              ) : (
                sessions.map((s) => (
                  <option
                    key={s.config.id}
                    value={s.config.id}
                    disabled={Boolean(fromBotId) && s.config.id === fromBotId}
                  >
                    Para: {s.config.name}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="handoff-popover-row">
            <input
              type="text"
              className="handoff-input"
              value={handoffAction}
              onChange={(e) => setHandoffAction(e.target.value)}
              placeholder="Ação objetiva em 1 linha (ex.: Revisar diff em ptyManager.ts)..."
              disabled={sessions.length === 0}
              aria-label="Ação objetiva do handoff"
            />
            <button type="submit" className="handoff-submit" disabled={!canDispatchHandoff}>
              Enviar Handoff
            </button>
          </div>

          <div className="handoff-popover-footer">
            <button
              type="button"
              className={`auto-detect-toggle ${handoffConfig.autoDetectInPty ? 'is-on' : ''}`}
              onClick={() => onToggleAutoDetect(!handoffConfig.autoDetectInPty)}
            >
              <span
                className={`status-dot ${handoffConfig.autoDetectInPty ? 'is-available' : 'state-stopped'}`}
              />
              <span>Auto PTY: {handoffConfig.autoDetectInPty ? 'ON' : 'OFF'}</span>
            </button>

            <button
              type="button"
              className="mini-pill-btn"
              onClick={() => {
                setIsHandoffOpen(false);
                onOpenMemoryDrawer();
              }}
            >
              Abrir .memoria/
            </button>
          </div>
        </form>
      )}

      {/* Signature Rounded Bottom Pill Composer ("+ Mensagem para @bot... [➤]") */}
      <form
        className="bottom-pill-form"
        onSubmit={handlePromptSubmit}
        style={
          {
            '--bot-accent': activeSession?.config.accentColor ?? '#ff2d4b',
          } as React.CSSProperties
        }
      >
        <button
          type="button"
          className={`pill-plus-btn ${isHandoffOpen ? 'is-active' : ''}`}
          onClick={() => setIsHandoffOpen((prev) => !prev)}
          title="Handoff rápido entre bots e .memoria/"
          aria-label="Abrir handoff rápido"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            style={{
              transform: isHandoffOpen ? 'rotate(45deg)' : undefined,
              transition: 'transform 160ms ease',
            }}
          >
            <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
        </button>

        <input
          type="text"
          className="pill-prompt-input"
          value={promptText}
          onChange={(e) => setPromptText(e.target.value)}
          onKeyDown={handlePromptKeyDown}
          placeholder={placeholderText}
          disabled={!activeSession}
          aria-label={placeholderText}
        />

        <button
          type="submit"
          className="pill-send-btn"
          disabled={!canSendPrompt}
          title={
            activeSession
              ? `Enviar mensagem para ${activeSession.config.name} (Enter)`
              : 'Criar primeiro bot'
          }
          aria-label={activeSession ? 'Enviar mensagem' : 'Criar primeiro bot'}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <path
              d="M8 12.5V3.5M8 3.5L4.2 7.3M8 3.5L11.8 7.3"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </form>
    </footer>
  );
};
