import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  AvatarLookDirection,
  BotRuntimeState,
  BotSessionSnapshot,
  CliProviderInfo,
  HubLayoutMode,
  MemorySnapshot,
  TurnLockState,
} from '@shared/types';
import { BotAvatar } from './BotAvatar';
import {
  cyclePreviewBotState,
  isStandalonePreview,
  triggerPreviewHandoffDemo,
  triggerPreviewTurnLockDemo,
} from '../vscodeApi';

export interface BotStageHeaderProps {
  workspaceName: string;
  providers: CliProviderInfo[];
  sessions: BotSessionSnapshot[];
  focusedBotId: string | null;
  layoutMode: HubLayoutMode;
  turnLock: TurnLockState;
  memory: MemorySnapshot;
  isMemoryDrawerOpen: boolean;
  onSelectBot: (botId: string) => void;
  onChangeLayout: (mode: HubLayoutMode) => void;
  onOpenBotManager: (mode: 'list' | 'create') => void;
  onToggleMemoryDrawer: () => void;
  onResetTurnLock: () => void;
}

interface BeamGeometry {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  label: string;
}

function getStatusText(session: BotSessionSnapshot): string {
  switch (session.state) {
    case 'working':
      return 'Trabalhando';
    case 'waiting_input':
      return 'Aguardando Input';
    case 'handoff':
      return session.handoffTargetName
        ? `Handoff → ${session.handoffTargetName}`
        : 'Handoff';
    case 'idle':
      return 'Ocioso';
    case 'stopped':
      return 'Parado';
    case 'error':
      return 'Erro';
  }
}

function getStateTooltip(state: BotRuntimeState, session: BotSessionSnapshot): string {
  if (state === 'waiting_input' && session.waitingReason) {
    return `Aguardando confirmação: ${session.waitingReason}`;
  }
  if (state === 'error' && session.errorMessage) {
    return `Erro: ${session.errorMessage}`;
  }
  if (state === 'handoff' && session.handoffTargetName) {
    return `Delegando tarefa para ${session.handoffTargetName}`;
  }
  return `${session.config.name} (${session.config.cliProvider}) — ${getStatusText(session)}`;
}

export const BotStageHeader: React.FC<BotStageHeaderProps> = ({
  workspaceName,
  providers,
  sessions,
  focusedBotId,
  layoutMode,
  turnLock,
  memory,
  isMemoryDrawerOpen,
  onSelectBot,
  onChangeLayout,
  onOpenBotManager,
  onToggleMemoryDrawer,
  onResetTurnLock,
}) => {
  const stageWrapperRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const avatarRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [beam, setBeam] = useState<BeamGeometry | null>(null);
  const standalone = isStandalonePreview();

  const availableCliCount = providers.filter((p) => p.available).length;

  // Detect any active handoff between bots visible on the stage
  const activeHandoffSession = sessions.find(
    (s) => s.state === 'handoff' && Boolean(s.handoffTargetId),
  );
  const handoffSourceId = activeHandoffSession?.config.id ?? null;
  const handoffTargetId = activeHandoffSession?.handoffTargetId ?? null;

  const recomputeBeam = () => {
    if (!handoffSourceId || !handoffTargetId || !stageWrapperRef.current) {
      setBeam(null);
      return;
    }
    const sourceEl = avatarRefs.current.get(handoffSourceId);
    const targetEl = avatarRefs.current.get(handoffTargetId);
    if (!sourceEl || !targetEl) {
      setBeam(null);
      return;
    }
    const wrapperRect = stageWrapperRef.current.getBoundingClientRect();
    const sRect = sourceEl.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();

    const fromX = sRect.left - wrapperRect.left + sRect.width / 2;
    const fromY = sRect.top - wrapperRect.top - 7;
    const toX = tRect.left - wrapperRect.left + tRect.width / 2;
    const toY = tRect.top - wrapperRect.top - 7;

    const targetSession = sessions.find((s) => s.config.id === handoffTargetId);
    const label = `${activeHandoffSession?.config.name ?? ''} → ${targetSession?.config.name ?? activeHandoffSession?.handoffTargetName ?? ''}`;
    setBeam({ fromX, fromY, toX, toY, label });
  };

  useLayoutEffect(() => {
    recomputeBeam();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoffSourceId, handoffTargetId, sessions.length]);

  useEffect(() => {
    if (!handoffSourceId || !handoffTargetId) {
      setBeam(null);
      return;
    }
    const wrapper = stageWrapperRef.current;
    const track = trackRef.current;
    const handleUpdate = () => recomputeBeam();

    window.addEventListener('resize', handleUpdate);
    track?.addEventListener('scroll', handleUpdate, { passive: true });
    const ro = wrapper ? new ResizeObserver(handleUpdate) : null;
    if (ro && wrapper) {
      ro.observe(wrapper);
    }

    return () => {
      window.removeEventListener('resize', handleUpdate);
      track?.removeEventListener('scroll', handleUpdate);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoffSourceId, handoffTargetId]);

  const computeLookDirection = (session: BotSessionSnapshot, idx: number): AvatarLookDirection => {
    if (session.state === 'handoff' && session.handoffTargetId) {
      const targetIdx = sessions.findIndex((s) => s.config.id === session.handoffTargetId);
      if (targetIdx !== -1 && targetIdx !== idx) {
        return targetIdx > idx ? 'right' : 'left';
      }
      return 'right';
    }
    // Target bot subtly glances back toward the bot handing off to it
    if (handoffSourceId && handoffTargetId === session.config.id) {
      const sourceIdx = sessions.findIndex((s) => s.config.id === handoffSourceId);
      if (sourceIdx !== -1 && sourceIdx !== idx) {
        return sourceIdx > idx ? 'right' : 'left';
      }
    }
    if (session.state === 'waiting_input') {
      return 'user';
    }
    return 'center';
  };

  const turnLockLabel = turnLock.locked
    ? `Bloqueado ${turnLock.chainDepth}/${turnLock.maxChainedHandoffs}`
    : `Trava: ${turnLock.chainDepth}/${turnLock.maxChainedHandoffs}`;

  return (
    <>
      <header className="stage-header">
        <div className="stage-toolbar">
          <div className="stage-brand">
            <div className="brand-orb" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="5" stroke="#38bdf8" strokeWidth="2" />
                <ellipse
                  cx="12"
                  cy="12"
                  rx="10"
                  ry="4.2"
                  transform="rotate(-25 12 12)"
                  stroke="#c084fc"
                  strokeWidth="1.6"
                />
              </svg>
            </div>
            <div className="brand-title-group">
              <span className="brand-title">Multi-CLI Bot Hub</span>
              {workspaceName && (
                <span className="brand-workspace" title={workspaceName}>
                  {workspaceName}
                </span>
              )}
              {standalone && (
                <span className="preview-pill" title="Modo Preview Interativo fora do VS Code">
                  Preview
                </span>
              )}
            </div>
          </div>

          <div className="stage-controls">
            {/* Layout Segmented Toggle: Modo Foco vs Grade Lado a Lado */}
            <div className="segmented-control" role="group" aria-label="Modo de layout">
              <button
                type="button"
                className={`segmented-btn ${layoutMode === 'focus' ? 'is-active' : ''}`}
                onClick={() => onChangeLayout('focus')}
                title="Exibir um bot em tela cheia com abas no palco"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
                </svg>
                Modo Foco
              </button>
              <button
                type="button"
                className={`segmented-btn ${layoutMode === 'split' ? 'is-active' : ''}`}
                onClick={() => onChangeLayout('split')}
                title="Exibir 2 ou mais bots lado a lado simultaneamente"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="1.8" y="2.5" width="5.4" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
                  <rect x="8.8" y="2.5" width="5.4" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
                </svg>
                Grade Lado a Lado
              </button>
            </div>

            {/* Turn Lock Status Pill */}
            <button
              type="button"
              className={`tool-pill tool-pill-mono ${
                turnLock.locked ? 'is-locked' : turnLock.chainDepth > 0 ? 'is-warn' : ''
              }`}
              onClick={onResetTurnLock}
              title={
                turnLock.locked
                  ? 'Trava de Turnos bloqueada — clique para resetar o contador'
                  : 'Trava de Turnos (handoffs automáticos encadeados) — clique para resetar'
              }
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.4" />
                <path
                  d={turnLock.locked ? 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' : 'M5.5 7V5a2.5 2.5 0 0 1 4.7-1.2'}
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
              <span>{turnLockLabel}</span>
            </button>

            {/* CLI Discovery Status Pill */}
            <button
              type="button"
              className="tool-pill tool-pill-mono"
              onClick={() => onOpenBotManager('list')}
              title="Abrir descoberta de CLIs no PATH e gerenciador de bots"
            >
              <span
                className={`status-dot ${availableCliCount > 0 ? 'is-available' : 'state-error'}`}
              />
              <span>
                {availableCliCount}/{providers.length} CLIs
              </span>
            </button>

            {/* .memoria/ Drawer Toggle */}
            <button
              type="button"
              className={`tool-pill tool-pill-mono ${isMemoryDrawerOpen ? 'is-active' : ''}`}
              onClick={onToggleMemoryDrawer}
              title={
                memory.gitExcluded
                  ? 'Abrir .memoria/ (protegida em .git/info/exclude)'
                  : 'Abrir .memoria/'
              }
            >
              <span
                className={`status-dot ${memory.gitExcluded ? 'is-available' : 'state-waiting_input'}`}
              />
              <span>.memoria/</span>
            </button>

            {/* + Novo Bot CTA */}
            <button
              type="button"
              className="btn-primary"
              onClick={() => onOpenBotManager('create')}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
              <span>Novo Bot</span>
            </button>
          </div>
        </div>

        {/* Grok Bot Horizontal Stage */}
        {sessions.length > 0 && (
          <div className="bot-stage-wrapper" ref={stageWrapperRef}>
            <div className="bot-stage-track" ref={trackRef} role="tablist" aria-label="Palco de Bots">
              {sessions.map((session, idx) => {
                const isFocused = session.config.id === focusedBotId;
                const isHandoffTarget = handoffTargetId === session.config.id;
                const lookDir = computeLookDirection(session, idx);

                return (
                  <button
                    key={session.config.id}
                    type="button"
                    role="tab"
                    aria-selected={isFocused}
                    className={`stage-bot-card state-${session.state} ${
                      isFocused ? 'is-focused' : ''
                    } ${isHandoffTarget ? 'is-handoff-target' : ''}`}
                    style={
                      { '--bot-accent': session.config.accentColor } as React.CSSProperties
                    }
                    onClick={() => onSelectBot(session.config.id)}
                    title={getStateTooltip(session.state, session)}
                  >
                    <div
                      className="stage-bot-avatar-slot"
                      ref={(el) => {
                        if (el) {
                          avatarRefs.current.set(session.config.id, el);
                        } else {
                          avatarRefs.current.delete(session.config.id);
                        }
                      }}
                    >
                      <BotAvatar
                        preset={session.config.avatar}
                        accentColor={session.config.accentColor}
                        state={session.state}
                        lookDirection={lookDir}
                        size={48}
                        label={`${session.config.name} (${session.state})`}
                      />
                    </div>

                    <div className="stage-bot-meta">
                      <div className="stage-bot-top">
                        <span className="bot-handle">{session.config.name}</span>
                        <span className={`cli-badge cli-${session.config.cliProvider}`}>
                          {session.config.cliProvider}
                        </span>
                      </div>

                      <div className="stage-status-row">
                        <span className={`status-dot state-${session.state}`} />
                        <span className={`state-pill state-${session.state}`}>
                          {isHandoffTarget && session.state !== 'handoff'
                            ? 'Recebendo Handoff'
                            : getStatusText(session)}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Animated Directional Handoff Connector Beam */}
            {beam && (
              <svg className="stage-beam-overlay" width="100%" height="100%" aria-hidden="true">
                <defs>
                  <linearGradient id="stage-handoff-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#c084fc" />
                    <stop offset="50%" stopColor="#38bdf8" />
                    <stop offset="100%" stopColor="#34d399" />
                  </linearGradient>
                  <marker
                    id="stage-handoff-arrow"
                    markerWidth="8"
                    markerHeight="8"
                    refX="6"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M 1 1 L 7 4 L 1 7 z" fill="#34d399" />
                  </marker>
                </defs>
                {(() => {
                  const midX = (beam.fromX + beam.toX) / 2;
                  const anchorY = Math.min(beam.fromY, beam.toY);
                  const controlY = anchorY - 22;
                  const pillY = anchorY - 12;
                  const pathD = `M ${beam.fromX} ${anchorY + 1} Q ${midX} ${controlY} ${beam.toX} ${anchorY + 1}`;
                  const pillW = Math.max(128, Math.round(beam.label.length * 6.8 + 24));
                  return (
                    <>
                      <path
                        d={pathD}
                        fill="none"
                        stroke="rgba(168, 85, 247, 0.35)"
                        strokeWidth="5.5"
                        strokeLinecap="round"
                      />
                      <path
                        d={pathD}
                        fill="none"
                        stroke="url(#stage-handoff-grad)"
                        strokeWidth="2.2"
                        strokeDasharray="8 6"
                        strokeLinecap="round"
                        markerEnd="url(#stage-handoff-arrow)"
                        style={{ animation: 'beam-dash 0.75s linear infinite' }}
                      />
                      <g transform={`translate(${midX}, ${pillY})`}>
                        <rect
                          x={-pillW / 2}
                          y="-9"
                          width={pillW}
                          height="18"
                          rx="9"
                          fill="#121829"
                          stroke="#c084fc"
                          strokeWidth="1.2"
                        />
                        <text
                          x="0"
                          y="3"
                          textAnchor="middle"
                          fill="#f3e8ff"
                          fontSize="10"
                          fontWeight="700"
                          fontFamily="var(--font-mono)"
                        >
                          {beam.label}
                        </text>
                      </g>
                    </>
                  );
                })()}
              </svg>
            )}
          </div>
        )}
      </header>

      {/* Standalone Browser Preview Interactive Demo Strip */}
      {standalone && (
        <div className="preview-demo-strip">
          <span>Modo Preview Interativo (Mock Extension Host com xterm.js real)</span>
          <div className="preview-demo-actions">
            <button
              type="button"
              className="preview-demo-btn"
              onClick={() => triggerPreviewHandoffDemo()}
            >
              ⚡ Animar Handoff
            </button>
            <button
              type="button"
              className="preview-demo-btn"
              onClick={() => triggerPreviewTurnLockDemo()}
            >
              🔒 Simular Trava 2/2
            </button>
            {sessions[2] && (
              <button
                type="button"
                className="preview-demo-btn"
                onClick={() => cyclePreviewBotState(sessions[2].config.id)}
              >
                ↻ Alternar Estado {sessions[2].config.name}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
};
