import React, { useEffect, useState } from 'react';
import {
  ALL_BOT_AVATAR_PRESETS,
  DEFAULT_BOT_ACCENT_COLORS,
  type BotAvatarPreset,
  type BotCreateInput,
  type BotRuntimeState,
  type BotScope,
  type BotSessionSnapshot,
  type BotUpdateInput,
  type CliProviderId,
  type CliProviderInfo,
} from '@shared/types';
import { AVATAR_PRESET_LABELS, BotAvatar } from './BotAvatar';

export interface BotManagerModalProps {
  isOpen: boolean;
  initialMode: 'list' | 'create' | 'edit';
  initialEditBotId: string | null;
  providers: CliProviderInfo[];
  sessions: BotSessionSnapshot[];
  onClose: () => void;
  onRefreshClis: () => void;
  onCreateBot: (bot: BotCreateInput) => void;
  onUpdateBot: (bot: BotUpdateInput) => void;
  onDeleteBot: (botId: string) => void;
  onStartBot: (botId: string) => void;
}

const FLAG_PRESET_SUGGESTIONS: readonly string[] = [
  '--model sonnet',
  '--dangerously-skip-permissions',
  '--approval-mode suggest',
  '--explain',
];

function normalizeHandlePreview(raw: string): string {
  const cleaned = raw.trim().replace(/^@+/, '').replace(/\s+/g, '-').toLowerCase();
  return cleaned ? `@${cleaned}` : '@';
}

export const BotManagerModal: React.FC<BotManagerModalProps> = ({
  isOpen,
  initialMode,
  initialEditBotId,
  providers,
  sessions,
  onClose,
  onRefreshClis,
  onCreateBot,
  onUpdateBot,
  onDeleteBot,
  onStartBot,
}) => {
  const availableProviders = providers.filter((p) => p.available);
  const firstAvailableProviderId: CliProviderId | '' = availableProviders[0]?.id ?? '';

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState<string>('@novo-bot');
  const [avatar, setAvatar] = useState<BotAvatarPreset>('grok-orb');
  const [accentColor, setAccentColor] = useState<string>(DEFAULT_BOT_ACCENT_COLORS[0]);
  const [cliProvider, setCliProvider] = useState<CliProviderId | ''>(firstAvailableProviderId);
  const [flags, setFlags] = useState<string>('');
  const [role, setRole] = useState<string>('');
  const [scope, setScope] = useState<BotScope>('workspace');
  const [previewState, setPreviewState] = useState<BotRuntimeState>('idle');
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState<boolean>(false);

  const loadCreateDefaults = () => {
    setEditingId(null);
    setName('');
    setAvatar(ALL_BOT_AVATAR_PRESETS[sessions.length % ALL_BOT_AVATAR_PRESETS.length]);
    setAccentColor(
      DEFAULT_BOT_ACCENT_COLORS[sessions.length % DEFAULT_BOT_ACCENT_COLORS.length],
    );
    setCliProvider(availableProviders[0]?.id ?? '');
    setFlags('');
    setRole('');
    setScope('workspace');
    setPreviewState('idle');
    setFormError(null);
  };

  const loadBotForEdit = (botId: string) => {
    const found = sessions.find((s) => s.config.id === botId);
    if (!found) {
      loadCreateDefaults();
      return;
    }
    setEditingId(found.config.id);
    setName(found.config.name);
    setAvatar(found.config.avatar);
    setAccentColor(found.config.accentColor);
    const providerAvailable = providers.some(
      (p) => p.id === found.config.cliProvider && p.available,
    );
    setCliProvider(providerAvailable ? found.config.cliProvider : (availableProviders[0]?.id ?? ''));
    setFlags(found.config.flags);
    setRole(found.config.role);
    setScope(found.config.scope);
    setPreviewState(found.state === 'stopped' ? 'idle' : found.state);
    setFormError(
      providerAvailable
        ? null
        : `O CLI anterior (${found.config.cliProvider}) não foi detectado no PATH. Selecione um CLI disponível.`,
    );
  };

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setConfirmDeleteId(null);
    if (initialMode === 'edit' && initialEditBotId) {
      loadBotForEdit(initialEditBotId);
    } else if (initialMode === 'create' || sessions.length === 0) {
      loadCreateDefaults();
    } else if (sessions[0]) {
      loadBotForEdit(sessions[0].config.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialMode, initialEditBotId]);

  useEffect(() => {
    if (isOpen && !cliProvider && firstAvailableProviderId) {
      setCliProvider(firstAvailableProviderId);
    }
  }, [isOpen, cliProvider, firstAvailableProviderId]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const handleRefreshClick = () => {
    setIsScanning(true);
    onRefreshClis();
    window.setTimeout(() => setIsScanning(false), 600);
  };

  const handleAppendFlag = (flag: string) => {
    const current = flags.trim();
    if (current.includes(flag)) {
      return;
    }
    setFlags(current ? `${current} ${flag}` : flag);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const normalized = normalizeHandlePreview(name);
    if (normalized === '@' || normalized.length < 2) {
      setFormError('Informe um handle válido para o bot (ex.: @arquiteto, @coder).');
      return;
    }

    if (!cliProvider) {
      setFormError('Nenhum CLI disponível selecionado. Instale um dos CLIs suportados e re-escaneie o PATH.');
      return;
    }

    const selectedProvider = providers.find((p) => p.id === cliProvider);
    if (!selectedProvider || !selectedProvider.available) {
      setFormError(`O CLI "${cliProvider}" não está instalado no PATH.`);
      return;
    }

    const duplicate = sessions.some(
      (s) =>
        s.config.id !== editingId &&
        s.config.name.toLowerCase() === normalized.toLowerCase(),
    );
    if (duplicate) {
      setFormError(`Já existe um bot com o handle ${normalized}. Escolha outro nome.`);
      return;
    }

    const cleanedRole =
      role.trim() ||
      'Assistente técnico conciso. Siga .memoria/contexto_geral.md e registre conclusões em .memoria/handoffs.log.';

    if (editingId) {
      onUpdateBot({
        id: editingId,
        name: normalized,
        avatar,
        accentColor,
        cliProvider,
        flags: flags.trim(),
        role: cleanedRole,
        scope,
      });
    } else {
      onCreateBot({
        name: normalized,
        avatar,
        accentColor,
        cliProvider,
        flags: flags.trim(),
        role: cleanedRole,
        scope,
      });
    }

    onClose();
  };

  return (
    <div
      className="overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Descoberta de CLIs e Gerenciador de Bots"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="modal-card">
        {/* Header */}
        <div className="modal-header">
          <div className="modal-title-block">
            <h2 className="modal-title">CLIs Detectados &amp; Gerenciador de Bots</h2>
            <p className="modal-subtitle">
              Apenas CLIs instalados no PATH podem ser usados na criação de novos bots (RF01 / RF03).
            </p>
          </div>
          <button
            type="button"
            className="btn-icon"
            onClick={onClose}
            aria-label="Fechar modal"
            title="Fechar (Esc)"
          >
            ✕
          </button>
        </div>

        <div className="modal-body">
          {/* Section 1: CLI Auto-Discovery (RF01) */}
          <section>
            <div className="section-header-row">
              <h3 className="section-label">
                CLIs Detectados no Sistema ({availableProviders.length} de {providers.length} disponíveis)
              </h3>
              <button
                type="button"
                className="btn-secondary"
                onClick={handleRefreshClick}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  className={isScanning ? 'spin-icon' : undefined}
                  aria-hidden="true"
                >
                  <path
                    d="M13 8a5 5 0 1 1-1.46-3.54L13 6V2.5M13 6H9.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                Re-escanear PATH
              </button>
            </div>

            <div className="cli-grid">
              {providers.map((provider) => (
                <div
                  key={provider.id}
                  className={`cli-card ${provider.available ? 'is-available' : 'is-unavailable'}`}
                  title={
                    provider.available
                      ? `${provider.displayName}\nCaminho: ${provider.resolvedPath ?? provider.spawnCommand ?? ''}${provider.version ? `\nVersão: ${provider.version}` : ''}`
                      : `Binários procurados no PATH: ${provider.binaryCandidates.join(', ')}`
                  }
                >
                  <div className="cli-card-top">
                    <span className="cli-card-name">{provider.displayName}</span>
                    <span
                      className={`availability-badge ${
                        provider.available ? 'is-available' : 'is-unavailable'
                      }`}
                    >
                      {provider.available ? 'Disponível' : 'Não instalado'}
                    </span>
                  </div>
                  <span className="cli-card-detail">
                    {provider.available
                      ? provider.version || provider.resolvedPath || provider.binaryCandidates[0]
                      : `Binário: ${provider.binaryCandidates.join(' | ')}`}
                  </span>
                  {provider.available && provider.resolvedPath && (
                    <span className="cli-card-detail" style={{ opacity: 0.72 }}>
                      {provider.resolvedPath}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </section>

          {/* Section 2: Bots CRUD + Live Grok Avatar Configurator (RF03) */}
          <section>
            <div className="section-header-row">
              <h3 className="section-label">
                Bots Configurados ({sessions.length})
              </h3>
              <button
                type="button"
                className="btn-primary"
                onClick={loadCreateDefaults}
                disabled={availableProviders.length === 0}
              >
                + Novo Bot
              </button>
            </div>

            <div className="bot-manager-split">
              {/* Left List of Existing Bots */}
              <div className="bot-list-panel">
                {sessions.length === 0 ? (
                  <div className="bot-list-item" style={{ justifyContent: 'center', color: 'var(--text-muted)' }}>
                    Nenhum bot configurado ainda.
                  </div>
                ) : (
                  sessions.map((session) => {
                    const isSelected = editingId === session.config.id;
                    const confirming = confirmDeleteId === session.config.id;
                    return (
                      <div
                        key={session.config.id}
                        className={`bot-list-item ${isSelected ? 'is-selected' : ''}`}
                      >
                        <BotAvatar
                          preset={session.config.avatar}
                          accentColor={session.config.accentColor}
                          state={session.state}
                          size={34}
                        />
                        <div className="bot-list-item-info">
                          <span className="bot-handle">{session.config.name}</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                            <span className={`cli-badge cli-${session.config.cliProvider}`}>
                              {session.config.cliProvider}
                            </span>
                            <span className="form-hint">{session.config.scope}</span>
                            {!session.cliAvailable && (
                              <span
                                className="availability-badge is-unavailable"
                                title="CLI não detectado no PATH"
                              >
                                Offline
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="bot-list-item-actions">
                          {session.state === 'stopped' && session.cliAvailable && (
                            <button
                              type="button"
                              className="btn-icon"
                              onClick={() => onStartBot(session.config.id)}
                              title="Iniciar bot"
                              aria-label={`Iniciar ${session.config.name}`}
                            >
                              ▶
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-icon"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              loadBotForEdit(session.config.id);
                            }}
                            title="Editar bot"
                            aria-label={`Editar ${session.config.name}`}
                          >
                            ✎
                          </button>
                          {confirming ? (
                            <button
                              type="button"
                              className="btn-danger"
                              style={{ padding: '2px 6px', fontSize: '10.5px' }}
                              onClick={() => {
                                onDeleteBot(session.config.id);
                                setConfirmDeleteId(null);
                                if (editingId === session.config.id) {
                                  loadCreateDefaults();
                                }
                              }}
                            >
                              Confirmar
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn-icon"
                              onClick={() => setConfirmDeleteId(session.config.id)}
                              title="Remover bot"
                              aria-label={`Remover ${session.config.name}`}
                            >
                              🗑
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Right Create / Edit Form */}
              <form className="bot-form-card" onSubmit={handleSubmit}>
                {/* Interactive Grok Bot Live Avatar Preview */}
                <div
                  className="avatar-preview-stage"
                  style={{ '--bot-accent': accentColor } as React.CSSProperties}
                >
                  <BotAvatar
                    preset={avatar}
                    accentColor={accentColor}
                    state={previewState}
                    lookDirection={
                      previewState === 'handoff'
                        ? 'right'
                        : previewState === 'waiting_input'
                          ? 'user'
                          : 'center'
                    }
                    size={76}
                  />
                  <div className="avatar-preview-meta">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span className="bot-handle" style={{ fontSize: '14px' }}>
                        {normalizeHandlePreview(name || 'novo-bot')}
                      </span>
                      {cliProvider && (
                        <span className={`cli-badge cli-${cliProvider}`}>{cliProvider}</span>
                      )}
                      <span className="form-hint">
                        {editingId ? 'Editando bot existente' : 'Novo Grok Bot'}
                      </span>
                    </div>
                    <div className="preview-state-pills" role="group" aria-label="Prévia de estado do avatar">
                      {(
                        [
                          { state: 'idle', label: 'Ocioso' },
                          { state: 'working', label: 'Trabalhando' },
                          { state: 'waiting_input', label: 'Input ?' },
                          { state: 'handoff', label: 'Handoff →' },
                        ] as const
                      ).map((item) => (
                        <button
                          key={item.state}
                          type="button"
                          className={`mini-pill-btn ${previewState === item.state ? 'is-active' : ''}`}
                          onClick={() => setPreviewState(item.state)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Handle + Scope */}
                <div className="form-grid-2">
                  <div className="form-field">
                    <label className="form-label" htmlFor="bot-handle-input">
                      Handle (@nome único)
                    </label>
                    <input
                      id="bot-handle-input"
                      type="text"
                      className="form-input is-mono"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="@arquiteto, @coder, @revisor..."
                      required
                    />
                  </div>

                  <div className="form-field">
                    <span className="form-label">Escopo de Persistência</span>
                    <div className="segmented-control" style={{ width: 'fit-content' }}>
                      <button
                        type="button"
                        className={`segmented-btn ${scope === 'workspace' ? 'is-active' : ''}`}
                        onClick={() => setScope('workspace')}
                      >
                        Workspace
                      </button>
                      <button
                        type="button"
                        className={`segmented-btn ${scope === 'global' ? 'is-active' : ''}`}
                        onClick={() => setScope('global')}
                      >
                        Global
                      </button>
                    </div>
                  </div>
                </div>

                {/* Avatar Preset Selector */}
                <div className="form-field">
                  <span className="form-label">Estilo do Avatar Grok Bot</span>
                  <div className="preset-grid">
                    {ALL_BOT_AVATAR_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`preset-tile ${avatar === preset ? 'is-selected' : ''}`}
                        onClick={() => setAvatar(preset)}
                      >
                        <BotAvatar
                          preset={preset}
                          accentColor={accentColor}
                          state="idle"
                          size={34}
                        />
                        <span>{AVATAR_PRESET_LABELS[preset]}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Accent Color Swatches */}
                <div className="form-field">
                  <span className="form-label">Cor de Destaque</span>
                  <div className="color-swatch-row">
                    {DEFAULT_BOT_ACCENT_COLORS.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        className={`color-swatch ${accentColor.toLowerCase() === hex.toLowerCase() ? 'is-selected' : ''}`}
                        style={{ backgroundColor: hex, color: hex }}
                        onClick={() => setAccentColor(hex)}
                        title={hex}
                        aria-label={`Cor ${hex}`}
                      />
                    ))}
                    <input
                      type="color"
                      value={accentColor}
                      onChange={(e) => setAccentColor(e.target.value)}
                      title="Cor personalizada"
                      style={{
                        width: 26,
                        height: 24,
                        padding: 0,
                        border: '1px solid var(--border-default)',
                        borderRadius: 6,
                        background: 'transparent',
                        cursor: 'pointer',
                      }}
                    />
                  </div>
                </div>

                {/* CLI Provider Selector (RF01: strictly blocks uninstalled CLIs) */}
                <div className="form-field">
                  <span className="form-label">Provedor CLI (somente detectados no PATH)</span>
                  <div className="provider-picker-grid">
                    {providers.map((provider) => {
                      const selected = cliProvider === provider.id;
                      return (
                        <button
                          key={provider.id}
                          type="button"
                          disabled={!provider.available}
                          className={`provider-option ${selected ? 'is-selected' : ''}`}
                          onClick={() => setCliProvider(provider.id)}
                          title={
                            provider.available
                              ? `Selecionar ${provider.displayName}`
                              : `${provider.displayName} não instalado no PATH (bloqueado por RF01)`
                          }
                        >
                          <span className="cli-card-name" style={{ fontSize: '11.5px' }}>
                            {provider.displayName}
                          </span>
                          <span
                            className={`availability-badge ${
                              provider.available ? 'is-available' : 'is-unavailable'
                            }`}
                          >
                            {provider.available ? 'Disponível' : 'Não instalado'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Startup Flags */}
                <div className="form-field">
                  <label className="form-label" htmlFor="bot-flags-input">
                    Flags de Inicialização (opcionais)
                  </label>
                  <input
                    id="bot-flags-input"
                    type="text"
                    className="form-input is-mono"
                    value={flags}
                    onChange={(e) => setFlags(e.target.value)}
                    placeholder="ex.: --model sonnet --dangerously-skip-permissions"
                  />
                  <div className="preview-state-pills">
                    {FLAG_PRESET_SUGGESTIONS.map((flag) => (
                      <button
                        key={flag}
                        type="button"
                        className="mini-pill-btn"
                        style={{ fontFamily: 'var(--font-mono)' }}
                        onClick={() => handleAppendFlag(flag)}
                      >
                        + {flag}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Short Role Instruction */}
                <div className="form-field">
                  <label className="form-label" htmlFor="bot-role-input">
                    Papel Curto (injetado no bootstrap com diretiva .memoria/)
                  </label>
                  <textarea
                    id="bot-role-input"
                    className="form-textarea"
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                    placeholder="Ex.: Engenheiro de implementação focado em TypeScript limpo, sem verbosidade."
                  />
                </div>

                {formError && (
                  <div className="form-error-box" role="alert">
                    {formError}
                  </div>
                )}

                {availableProviders.length === 0 && (
                  <div className="form-error-box" role="alert">
                    Nenhum CLI compatível foi detectado no PATH. Instale Claude Code, Codex, Copilot CLI, Antigravity ou Devin e clique em &ldquo;Re-escanear PATH&rdquo;.
                  </div>
                )}

                <div className="form-actions-row">
                  <button type="button" className="btn-secondary" onClick={onClose}>
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={availableProviders.length === 0}
                  >
                    {editingId ? 'Salvar Alterações' : 'Criar Bot'}
                  </button>
                </div>
              </form>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
