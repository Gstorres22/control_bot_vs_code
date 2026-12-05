import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AvatarLookDirection,
  BotSessionSnapshot,
  CliProviderInfo,
  MemorySnapshot,
} from '@shared/types';
import { BotAvatar } from './BotAvatar';

export interface BotRailProps {
  workspaceName: string;
  providers: CliProviderInfo[];
  sessions: BotSessionSnapshot[];
  activeBotId: string | null;
  handoffSourceId: string | null;
  handoffTargetId: string | null;
  isRosterOpen: boolean;
  isMemoryDrawerOpen: boolean;
  memory: MemorySnapshot;
  onSelectBot: (botId: string) => void;
  onToggleRoster: () => void;
  onCloseRoster: () => void;
  onOpenBotManager: (mode: 'list' | 'create') => void;
  onToggleMemoryDrawer: () => void;
}

interface VerticalBeamGeometry {
  fromY: number;
  toY: number;
}

function getProviderShortTag(
  providerId: string,
  provider?: CliProviderInfo,
): string {
  if (provider?.transport === 'vscode-lm' || providerId === 'copilot') {
    return 'COPILOT EXT';
  }
  return providerId.toUpperCase();
}

function getLiveSnippet(session: BotSessionSnapshot): string {
  switch (session.state) {
    case 'working':
      return 'Respondendo...';
    case 'waiting_input':
      return session.waitingReason
        ? `Aguardando você: ${session.waitingReason}`
        : 'Aguardando você confirmar [y/n]...';
    case 'handoff':
      return session.handoffTargetName
        ? `Handoff → ${session.handoffTargetName}`
        : 'Delegando handoff...';
    case 'error':
      return session.errorMessage ? `Erro: ${session.errorMessage}` : 'Erro ao iniciar sessão';
    case 'stopped':
      return session.cliAvailable ? 'Parado · clique ou envie mensagem para ativar' : 'Provedor indisponível';
    case 'idle':
      return session.config.role
        ? `Online · Pronto — ${session.config.role}`
        : 'Online · Pronto para conversar';
  }
}

export const BotRail: React.FC<BotRailProps> = ({
  workspaceName,
  providers,
  sessions,
  activeBotId,
  handoffSourceId,
  handoffTargetId,
  isRosterOpen,
  isMemoryDrawerOpen,
  memory,
  onSelectBot,
  onToggleRoster,
  onCloseRoster,
  onOpenBotManager,
  onToggleMemoryDrawer,
}) => {
  const [searchQuery, setSearchQuery] = useState<string>('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const tileRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [railBeam, setRailBeam] = useState<VerticalBeamGeometry | null>(null);

  const providersById = useMemo(
    () => new Map(providers.map((p) => [p.id, p])),
    [providers],
  );
  const availableCliCount = providers.filter((p) => p.available).length;

  // Measure vertical handoff beam between source & target avatars inside the slim rail
  const recomputeRailBeam = () => {
    if (!handoffSourceId || !handoffTargetId || !listRef.current) {
      setRailBeam(null);
      return;
    }
    const sourceEl = tileRefs.current.get(handoffSourceId);
    const targetEl = tileRefs.current.get(handoffTargetId);
    if (!sourceEl || !targetEl) {
      setRailBeam(null);
      return;
    }
    const listRect = listRef.current.getBoundingClientRect();
    const sRect = sourceEl.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    setRailBeam({
      fromY: sRect.top - listRect.top + sRect.height / 2,
      toY: tRect.top - listRect.top + tRect.height / 2,
    });
  };

  useLayoutEffect(() => {
    recomputeRailBeam();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoffSourceId, handoffTargetId, sessions.length]);

  useEffect(() => {
    if (!isRosterOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRoster();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRosterOpen, onCloseRoster]);

  const computeLookDirection = (session: BotSessionSnapshot): AvatarLookDirection => {
    if (session.state === 'handoff') {
      return 'right';
    }
    if (session.state === 'waiting_input') {
      return 'user';
    }
    if (handoffTargetId === session.config.id && handoffSourceId) {
      return 'left';
    }
    return 'center';
  };

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return sessions;
    }
    return sessions.filter(
      (s) =>
        s.config.name.toLowerCase().includes(q) ||
        s.config.cliProvider.toLowerCase().includes(q) ||
        s.config.role.toLowerCase().includes(q),
    );
  }, [sessions, searchQuery]);

  const activeGroup = filteredSessions.filter(
    (s) => s.state !== 'stopped' && s.state !== 'error',
  );
  const idleOrStoppedGroup = filteredSessions.filter(
    (s) => s.state === 'stopped' || s.state === 'error',
  );

  const featuredSession =
    sessions.find((s) => s.config.id === activeBotId) ?? sessions[0] ?? null;

  return (
    <>
      {/* Collapsed 58px Vertical Bot Rail (default right-side dock look) */}
      <aside className="bot-rail" aria-label="Barra lateral de Bots">
        <div className="bot-rail-list" ref={listRef} role="tablist" aria-orientation="vertical">
          {sessions.map((session) => {
            const isActive = session.config.id === activeBotId;
            const isTarget = handoffTargetId === session.config.id;
            const provider = providersById.get(session.config.cliProvider);
            return (
              <button
                key={session.config.id}
                ref={(el) => {
                  if (el) {
                    tileRefs.current.set(session.config.id, el);
                  } else {
                    tileRefs.current.delete(session.config.id);
                  }
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`rail-bot-tile state-${session.state} ${isActive ? 'is-active' : ''} ${
                  isTarget ? 'is-handoff-target' : ''
                }`}
                onClick={() => onSelectBot(session.config.id)}
                title={`${session.config.name} (${getProviderShortTag(session.config.cliProvider, provider)}) — ${getLiveSnippet(session)}`}
              >
                <BotAvatar
                  preset={session.config.avatar}
                  accentColor={session.config.accentColor}
                  state={session.state}
                  lookDirection={computeLookDirection(session)}
                  size={34}
                  showStateBadge={false}
                  label={`${session.config.name} (${session.state})`}
                />
                <span className={`rail-status-dot state-${session.state}`} />
              </button>
            );
          })}

          {/* Animated Vertical Handoff Beam connecting source & target avatars in the rail */}
          {railBeam && (
            <svg className="rail-beam-overlay" width="100%" height="100%" aria-hidden="true">
              <defs>
                <linearGradient id="rail-beam-grad" x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor="#c084fc" />
                  <stop offset="50%" stopColor="#38bdf8" />
                  <stop offset="100%" stopColor="#16c964" />
                </linearGradient>
              </defs>
              <path
                d={`M 48 ${railBeam.fromY} Q 57 ${(railBeam.fromY + railBeam.toY) / 2} 48 ${railBeam.toY}`}
                fill="none"
                stroke="url(#rail-beam-grad)"
                strokeWidth="2.4"
                strokeDasharray="6 5"
                strokeLinecap="round"
                style={{ animation: 'beam-dash 0.7s linear infinite' }}
              />
            </svg>
          )}
        </div>

        {/* Bottom Rail Utility Buttons (+, Roster Grid ⊞, .memoria/) */}
        <div className="bot-rail-footer">
          <button
            type="button"
            className="rail-action-btn"
            onClick={() => onOpenBotManager('create')}
            title="Novo Bot & Descoberta de Provedores"
            aria-label="Criar novo bot"
          >
            <svg width="17" height="17" viewBox="0 0 18 18" fill="none">
              <path d="M9 3.5v11M3.5 9h11" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
          </button>

          <button
            type="button"
            className={`rail-action-btn ${isRosterOpen ? 'is-active' : ''}`}
            onClick={onToggleRoster}
            title="Expandir lista completa de Bots"
            aria-label="Expandir lista de bots"
          >
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none">
              <rect x="2.5" y="2.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
              <rect x="10.5" y="2.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
              <rect x="2.5" y="10.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
              <rect x="10.5" y="10.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>

          <button
            type="button"
            className={`rail-action-btn ${isMemoryDrawerOpen ? 'is-active' : ''}`}
            onClick={onToggleMemoryDrawer}
            title={
              memory.gitExcluded
                ? 'Inspecionar .memoria/ (protegida em .git/info/exclude)'
                : 'Inspecionar .memoria/'
            }
            aria-label="Abrir memória compartilhada .memoria"
          >
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none">
              <path
                d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.2l1.4 1.6H14A1.5 1.5 0 0 1 15.5 7v6.5A1.5 1.5 0 0 1 14 15H4a1.5 1.5 0 0 1-1.5-1.5v-8Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
            </svg>
            <span
              className="rail-shield-pip"
              style={{
                background: memory.gitExcluded ? '#16c964' : '#f59e0b',
              }}
            />
          </button>
        </div>
      </aside>

      {/* Expanded Bot Roster Drawer (exact aesthetic of Reference Mockup #1) */}
      {isRosterOpen && (
        <>
          <div className="roster-backdrop" onMouseDown={onCloseRoster} />
          <aside
            className="bot-roster-drawer"
            role="dialog"
            aria-label="Lista expandida de Bots"
          >
            {/* Top Search + New Bot Row */}
            <div className="roster-top-bar">
              <div className="roster-search-wrap">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
                  <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
                  <path d="M10.8 10.8L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                <input
                  type="text"
                  className="roster-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Buscar bots..."
                  aria-label="Filtrar bots"
                />
              </div>

              <button
                type="button"
                className="roster-circle-btn"
                onClick={() => {
                  onCloseRoster();
                  onOpenBotManager('create');
                }}
                title="Criar novo bot"
                aria-label="Criar novo bot"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                </svg>
              </button>
            </div>

            <div className="roster-scroll">
              {/* Featured Active Bot Hero (like Sexta-feira in Reference Mockup #1) */}
              {featuredSession && !searchQuery.trim() && (
                <button
                  type="button"
                  className="roster-hero"
                  onClick={() => {
                    onSelectBot(featuredSession.config.id);
                    onCloseRoster();
                  }}
                >
                  <BotAvatar
                    preset={featuredSession.config.avatar}
                    accentColor={featuredSession.config.accentColor}
                    state={featuredSession.state}
                    lookDirection={computeLookDirection(featuredSession)}
                    size={68}
                    label={featuredSession.config.name}
                  />
                  <span className="roster-hero-name">{featuredSession.config.name}</span>
                  <span className="roster-hero-sub">
                    <span className={`cli-badge cli-${featuredSession.config.cliProvider}`}>
                      {getProviderShortTag(
                        featuredSession.config.cliProvider,
                        providersById.get(featuredSession.config.cliProvider),
                      )}
                    </span>
                    {featuredSession.activeModel && (
                      <span className="terminal-model-pill">{featuredSession.activeModel}</span>
                    )}
                  </span>
                </button>
              )}

              {/* Group 1: Active / Online Bots */}
              {activeGroup.length > 0 && (
                <div className="roster-group">
                  <span className="roster-group-label">Online · Ativos</span>
                  {activeGroup.map((session) => {
                    const isActive = session.config.id === activeBotId;
                    const provider = providersById.get(session.config.cliProvider);
                    return (
                      <button
                        key={session.config.id}
                        type="button"
                        className={`roster-row ${isActive ? 'is-active' : ''}`}
                        onClick={() => {
                          onSelectBot(session.config.id);
                          onCloseRoster();
                        }}
                      >
                        <BotAvatar
                          preset={session.config.avatar}
                          accentColor={session.config.accentColor}
                          state={session.state}
                          lookDirection={computeLookDirection(session)}
                          size={36}
                          showStateBadge={false}
                        />
                        <div className="roster-row-body">
                          <div className="roster-row-top">
                            <span className="roster-row-name">{session.config.name}</span>
                            <span className={`cli-badge cli-${session.config.cliProvider}`}>
                              {getProviderShortTag(session.config.cliProvider, provider)}
                            </span>
                          </div>
                          <span className="roster-row-snippet">{getLiveSnippet(session)}</span>
                        </div>
                        <span className={`roster-row-dot state-${session.state}`} />
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Group 2: Stopped / Offline Bots */}
              {idleOrStoppedGroup.length > 0 && (
                <div className="roster-group">
                  <span className="roster-group-label">Parados / Offline</span>
                  {idleOrStoppedGroup.map((session) => {
                    const isActive = session.config.id === activeBotId;
                    const provider = providersById.get(session.config.cliProvider);
                    return (
                      <button
                        key={session.config.id}
                        type="button"
                        className={`roster-row ${isActive ? 'is-active' : ''}`}
                        onClick={() => {
                          onSelectBot(session.config.id);
                          onCloseRoster();
                        }}
                      >
                        <BotAvatar
                          preset={session.config.avatar}
                          accentColor={session.config.accentColor}
                          state={session.state}
                          size={36}
                          showStateBadge={false}
                        />
                        <div className="roster-row-body">
                          <div className="roster-row-top">
                            <span className="roster-row-name">{session.config.name}</span>
                            <span className={`cli-badge cli-${session.config.cliProvider}`}>
                              {getProviderShortTag(session.config.cliProvider, provider)}
                            </span>
                          </div>
                          <span className="roster-row-snippet">{getLiveSnippet(session)}</span>
                        </div>
                        {session.state === 'error' && (
                          <span className="roster-row-dot state-error" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {filteredSessions.length === 0 && (
                <div style={{ padding: '16px 10px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '12px' }}>
                  Nenhum bot encontrado.
                </div>
              )}
            </div>

            {/* Roster Bottom Bar (Workspace + Provedores + Collapse) */}
            <div className="roster-footer">
              <button
                type="button"
                className="roster-workspace-chip"
                style={{ background: 'transparent', border: 'none', padding: 0, textAlign: 'left' }}
                onClick={() => {
                  onCloseRoster();
                  onOpenBotManager('list');
                }}
                title="Abrir descoberta de CLIs e extensões VS Code"
              >
                <span className="roster-workspace-icon" aria-hidden="true">
                  ⚡
                </span>
                <div className="roster-workspace-meta">
                  <span className="roster-workspace-name">
                    {workspaceName || 'Multi-CLI Bot Hub'}
                  </span>
                  <span className="roster-workspace-sub">
                    {availableCliCount}/{providers.length} provedores ativos
                  </span>
                </div>
              </button>

              <button
                type="button"
                className="roster-circle-btn"
                onClick={onCloseRoster}
                title="Recolher lista de bots"
                aria-label="Recolher lista de bots"
              >
                <svg width="15" height="15" viewBox="0 0 18 18" fill="none">
                  <rect x="2.5" y="2.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
                  <rect x="10.5" y="2.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
                  <rect x="2.5" y="10.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
                  <rect x="10.5" y="10.5" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </button>
            </div>
          </aside>
        </>
      )}
    </>
  );
};
