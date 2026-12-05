import React from 'react';
import type {
  BotSessionSnapshot,
  CliProviderInfo,
  HandoffEvent,
  HubLayoutMode,
  MemorySnapshot,
  TurnLockState,
} from '@shared/types';
import { BotAvatar } from './BotAvatar';

export interface BotStageHeaderProps {
  activeSession: BotSessionSnapshot | null;
  activeProvider?: CliProviderInfo;
  sessions: BotSessionSnapshot[];
  providers: CliProviderInfo[];
  layoutMode: HubLayoutMode;
  turnLock: TurnLockState;
  memory: MemorySnapshot;
  recentHandoffs: HandoffEvent[];
  isMemoryDrawerOpen: boolean;
  onToggleRoster: () => void;
  onChangeLayout: (mode: HubLayoutMode) => void;
  onOpenBotManager: (mode: 'list' | 'create', editId?: string | null) => void;
  onToggleMemoryDrawer: () => void;
  onResetTurnLock: () => void;
}

const LAYOUT_CYCLE: readonly HubLayoutMode[] = ['focus', 'stack', 'split'];

const LAYOUT_LABELS: Record<HubLayoutMode, string> = {
  focus: 'Foco (1 bot)',
  stack: 'Empilhado (vertical)',
  split: 'Lado a Lado',
};

function getStatusLabel(session: BotSessionSnapshot): string {
  switch (session.state) {
    case 'idle':
      return 'Online · Pronto';
    case 'working':
      return 'Respondendo...';
    case 'waiting_input':
      return 'Aguardando você';
    case 'handoff':
      return session.handoffTargetName ? `Handoff → ${session.handoffTargetName}` : 'Handoff';
    case 'stopped':
      return 'Parado';
    case 'error':
      return 'Erro';
  }
}

function getProviderPillText(
  providerId: string,
  provider?: CliProviderInfo,
): string {
  if (provider?.transport === 'vscode-lm' || providerId === 'copilot') {
    return 'COPILOT EXT';
  }
  return providerId.toUpperCase();
}

export const BotStageHeader: React.FC<BotStageHeaderProps> = ({
  activeSession,
  activeProvider,
  sessions,
  providers,
  layoutMode,
  turnLock,
  memory,
  recentHandoffs,
  isMemoryDrawerOpen,
  onToggleRoster,
  onChangeLayout,
  onOpenBotManager,
  onToggleMemoryDrawer,
  onResetTurnLock,
}) => {
  const availableCliCount = providers.filter((p) => p.available).length;
  const nextLayoutMode =
    LAYOUT_CYCLE[(LAYOUT_CYCLE.indexOf(layoutMode) + 1) % LAYOUT_CYCLE.length];

  // Live handoff session or latest handoff event for the centered activity divider
  const liveHandoffSession = sessions.find(
    (s) => s.state === 'handoff' && Boolean(s.handoffTargetId),
  );
  const latestHandoff = recentHandoffs[0];

  const dividerSourceBot = liveHandoffSession
    ? liveHandoffSession
    : latestHandoff?.fromBotId
      ? sessions.find((s) => s.config.id === latestHandoff.fromBotId)
      : undefined;

  const showDivider = Boolean(liveHandoffSession || latestHandoff);

  return (
    <>
      <header className="active-topbar">
        {/* Left: Roster trigger + Layout cycle button */}
        <div className="topbar-left">
          <button
            type="button"
            className="topbar-icon-btn"
            onClick={onToggleRoster}
            title="Expandir lista de bots"
            aria-label="Abrir lista de bots"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M2.5 4h11M2.5 8h11M2.5 12h7"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>

          {sessions.length > 1 && (
            <button
              type="button"
              className={`topbar-icon-btn ${layoutMode !== 'focus' ? 'is-active' : ''}`}
              onClick={() => onChangeLayout(nextLayoutMode)}
              title={`Layout atual: ${LAYOUT_LABELS[layoutMode]} — clique para alternar para ${LAYOUT_LABELS[nextLayoutMode]}`}
              aria-label={`Alternar layout (${LAYOUT_LABELS[layoutMode]})`}
            >
              {layoutMode === 'focus' && (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <rect x="2.2" y="2.5" width="11.6" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
                </svg>
              )}
              {layoutMode === 'stack' && (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <rect x="2.2" y="2.2" width="11.6" height="4.8" rx="1.3" stroke="currentColor" strokeWidth="1.4" />
                  <rect x="2.2" y="9" width="11.6" height="4.8" rx="1.3" stroke="currentColor" strokeWidth="1.4" />
                </svg>
              )}
              {layoutMode === 'split' && (
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <rect x="2" y="2.5" width="5.2" height="11" rx="1.4" stroke="currentColor" strokeWidth="1.4" />
                  <rect x="8.8" y="2.5" width="5.2" height="11" rx="1.4" stroke="currentColor" strokeWidth="1.4" />
                </svg>
              )}
              <span className="topbar-label-wide">{LAYOUT_LABELS[layoutMode]}</span>
            </button>
          )}
        </div>

        {/* Center: Signature Centered Rounded Active Bot Pill ([Blob] @name) */}
        <div className="topbar-center">
          {activeSession ? (
            <button
              type="button"
              className="active-bot-pill"
              onClick={() => onOpenBotManager('list', activeSession.config.id)}
              title={`${activeSession.config.name} — ${getStatusLabel(activeSession)} · ${activeProvider?.displayName ?? activeSession.config.cliProvider} (clique para editar)`}
            >
              <BotAvatar
                preset={activeSession.config.avatar}
                accentColor={activeSession.config.accentColor}
                state={activeSession.state}
                size={22}
                showStateBadge={false}
              />
              <span className={`status-dot state-${activeSession.state}`} />
              <span className="active-bot-pill-name">{activeSession.config.name}</span>
              <span className={`cli-badge cli-${activeSession.config.cliProvider}`}>
                {getProviderPillText(activeSession.config.cliProvider, activeProvider)}
              </span>
              {activeSession.activeModel && (
                <span className="terminal-model-pill topbar-label-wide">
                  {activeSession.activeModel}
                </span>
              )}
            </button>
          ) : (
            <span className="active-bot-pill" style={{ cursor: 'default' }}>
              <span className="active-bot-pill-name">Multi-CLI Bot Hub</span>
            </span>
          )}
        </div>

        {/* Right: Minimal Utility Icons (Turn Lock, .memoria/, Provedores/CLIs) */}
        <div className="topbar-right">
          <button
            type="button"
            className={`topbar-icon-btn ${
              turnLock.locked ? 'is-locked' : turnLock.chainDepth > 0 ? 'is-warn' : ''
            }`}
            onClick={onResetTurnLock}
            title={
              turnLock.locked
                ? `Trava de Turnos bloqueada (${turnLock.chainDepth}/${turnLock.maxChainedHandoffs}) — clique para resetar`
                : `Trava de Turnos: ${turnLock.chainDepth}/${turnLock.maxChainedHandoffs} — clique para resetar`
            }
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
              <rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.4" />
              <path
                d={turnLock.locked ? 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' : 'M5.5 7V5a2.5 2.5 0 0 1 4.7-1.2'}
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10.5px' }}>
              {turnLock.chainDepth}/{turnLock.maxChainedHandoffs}
            </span>
          </button>

          <button
            type="button"
            className={`topbar-icon-btn topbar-memory-btn ${isMemoryDrawerOpen ? 'is-active' : ''}`}
            onClick={onToggleMemoryDrawer}
            title={
              memory.gitExcluded
                ? '.memoria/ (protegida em .git/info/exclude)'
                : '.memoria/ (memória compartilhada)'
            }
            aria-label="Abrir .memoria/"
          >
            <span
              className={`status-dot ${memory.gitExcluded ? 'is-available' : 'state-waiting_input'}`}
            />
            <span className="topbar-label-wide" style={{ fontFamily: 'var(--font-mono)' }}>
              .memoria/
            </span>
          </button>

          <button
            type="button"
            className="topbar-icon-btn"
            onClick={() => onOpenBotManager('list', null)}
            title={`Gerenciar Bots e Provedores (${availableCliCount}/${providers.length} disponíveis)`}
            aria-label="Gerenciar Bots e Provedores"
          >
            <span
              className={`status-dot ${availableCliCount > 0 ? 'is-available' : 'state-error'}`}
            />
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10.5px' }}>
              {availableCliCount}/{providers.length}
            </span>
          </button>
        </div>
      </header>

      {/* Centered Inline Handoff Divider (inspired by "Mensagem de [🟠 Sexta-feira]") */}
      {showDivider && (
        <div className={`handoff-activity-divider ${liveHandoffSession ? 'is-live' : ''}`}>
          <span>{liveHandoffSession ? '⚡ Handoff de' : 'Último handoff de'}</span>
          {dividerSourceBot && (
            <BotAvatar
              preset={dividerSourceBot.config.avatar}
              accentColor={dividerSourceBot.config.accentColor}
              state={liveHandoffSession ? 'handoff' : dividerSourceBot.state}
              size={17}
              showStateBadge={false}
            />
          )}
          <span className="handoff-activity-text">
            {liveHandoffSession ? (
              <>
                <strong>{liveHandoffSession.config.name}</strong> →{' '}
                <strong>{liveHandoffSession.handoffTargetName}</strong>
              </>
            ) : latestHandoff ? (
              <>
                <strong>{latestHandoff.fromBotName}</strong> →{' '}
                <strong>{latestHandoff.toBotName}</strong>
                {latestHandoff.blockedByTurnLock ? ' (Bloqueado pela Trava)' : ''}
              </>
            ) : null}
          </span>
        </div>
      )}
    </>
  );
};
