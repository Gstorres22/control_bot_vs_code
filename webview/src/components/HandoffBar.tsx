import React, { useEffect, useState } from 'react';
import type {
  BotSessionSnapshot,
  HandoffConfig,
  HandoffEvent,
  TurnLockState,
} from '@shared/types';

export interface HandoffBarProps {
  sessions: BotSessionSnapshot[];
  handoffConfig: HandoffConfig;
  turnLock: TurnLockState;
  recentHandoffs: HandoffEvent[];
  onDispatchHandoff: (payload: {
    fromBotId?: string;
    toBotId: string;
    action: string;
  }) => void;
  onApprovePending: () => void;
  onResetTurnLock: () => void;
  onToggleAutoDetect: (enabled: boolean) => void;
}

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export const HandoffBar: React.FC<HandoffBarProps> = ({
  sessions,
  handoffConfig,
  turnLock,
  recentHandoffs,
  onDispatchHandoff,
  onApprovePending,
  onResetTurnLock,
  onToggleAutoDetect,
}) => {
  const [fromBotId, setFromBotId] = useState<string>('');
  const [toBotId, setToBotId] = useState<string>('');
  const [action, setAction] = useState<string>('');

  // Ensure a valid default target bot whenever sessions list updates
  useEffect(() => {
    if (sessions.length === 0) {
      setToBotId('');
      return;
    }
    const stillValid = sessions.some((s) => s.config.id === toBotId && s.config.id !== fromBotId);
    if (!stillValid) {
      const candidate =
        sessions.find((s) => s.config.id !== fromBotId) ?? sessions[0];
      setToBotId(candidate?.config.id ?? '');
    }
  }, [sessions, fromBotId, toBotId]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = action.trim();
    if (!trimmed || !toBotId) {
      return;
    }
    onDispatchHandoff({
      fromBotId: fromBotId || undefined,
      toBotId,
      action: trimmed,
    });
    setAction('');
  };

  const latestEvent = recentHandoffs[0];
  const pending = turnLock.pendingHandoff;
  const canDispatch = sessions.length > 0 && Boolean(toBotId) && action.trim().length > 0;

  return (
    <footer className="handoff-footer">
      {/* Turn Lock Alert Banner (RF05) */}
      {(turnLock.locked || pending) && (
        <div className="turn-lock-banner" role="alert">
          <div className="turn-lock-info">
            <div className="turn-lock-icon" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.5" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </div>
            <div className="turn-lock-copy">
              <span className="turn-lock-title">
                Trava de Turnos Ativada ({turnLock.chainDepth}/{turnLock.maxChainedHandoffs} handoffs encadeados)
              </span>
              <span className="turn-lock-detail">
                {pending
                  ? `Bloqueado: ${pending.fromBotName} → ${pending.toBotName} — "${pending.action}"`
                  : 'Limite de handoffs automáticos atingido. Aprove ou resete a trava para continuar.'}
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

      {/* Compact 1-Line Laconic Handoff Command Bar */}
      <form className="handoff-bar" onSubmit={handleSubmit}>
        <span className="handoff-tag" title="Protocolo de Handoff Lacônico via .memoria/handoffs.log">
          ⚡ Handoff
        </span>

        <select
          className="handoff-select"
          value={fromBotId}
          onChange={(e) => setFromBotId(e.target.value)}
          aria-label="Origem do handoff"
          title="Origem do handoff (Usuário reseta a Trava de Turnos)"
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
          title="Bot que receberá o comando lacônico no PTY"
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
                Para: {s.config.name} ({s.config.cliProvider})
              </option>
            ))
          )}
        </select>

        <input
          type="text"
          className="handoff-input"
          value={action}
          onChange={(e) => setAction(e.target.value)}
          placeholder="Ação objetiva em 1 linha (ex.: Revisar diff em src/services/ptyManager.ts)..."
          disabled={sessions.length === 0}
          aria-label="Ação objetiva do handoff"
        />

        <button type="submit" className="handoff-submit" disabled={!canDispatch}>
          Enviar Handoff
        </button>
      </form>

      {/* Subtle Telemetry & Auto-Detect Strip */}
      <div className="handoff-meta-strip">
        <span className="handoff-last-event">
          {latestEvent
            ? `Último: [${formatShortTime(latestEvent.timestamp)}] ${latestEvent.fromBotName} → ${latestEvent.toBotName}: ${latestEvent.action}${latestEvent.blockedByTurnLock ? ' (BLOQUEADO)' : ''}`
            : 'Comandos lacônicos gravados em .memoria/handoffs.log — sem conversa paralela.'}
        </span>

        <button
          type="button"
          className={`auto-detect-toggle ${handoffConfig.autoDetectInPty ? 'is-on' : ''}`}
          onClick={() => onToggleAutoDetect(!handoffConfig.autoDetectInPty)}
          title="Detectar automaticamente menções @bot na saída PTY respeitando a Trava de Turnos"
        >
          <span
            className={`status-dot ${handoffConfig.autoDetectInPty ? 'is-available' : 'state-stopped'}`}
          />
          <span>Auto PTY: {handoffConfig.autoDetectInPty ? 'ON' : 'OFF'}</span>
        </button>
      </div>
    </footer>
  );
};
