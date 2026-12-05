import React, { useEffect, useState } from 'react';
import {
  ALL_BOT_AVATAR_PRESETS,
  type BotAvatarPreset,
  type BotCreateInput,
  type BotRuntimeState,
  type BotScope,
  type BotSessionSnapshot,
  type BotUpdateInput,
  type CliProviderId,
  type CliProviderInfo,
} from '@shared/types';
import { AVATAR_PRESET_LABELS, BLOB_DEFAULT_COLORS, BotAvatar } from './BotAvatar';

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

const BLOB_COLOR_PALETTE: readonly string[] = [
  '#ff6b1a', // vibrant orange
  '#ff2d4b', // coral crimson
  '#16c964', // vivid emerald
  '#b87a3d', // warm amber bronze
  '#38bdf8', // sky cyan
  '#a855f7', // electric violet
  '#f59e0b', // golden amber
] as const;

const CLI_FLAG_PRESETS: readonly string[] = [
  '--model sonnet',
  '--dangerously-skip-permissions',
  '--approval-mode suggest',
];

function isVsCodeLmProvider(provider?: CliProviderInfo): boolean {
  return provider?.transport === 'vscode-lm' || provider?.id === 'copilot';
}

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
  const [accentColor, setAccentColor] = useState<string>(BLOB_COLOR_PALETTE[0]);
  const [cliProvider, setCliProvider] = useState<CliProviderId | ''>(firstAvailableProviderId);
  const [flags, setFlags] = useState<string>('');
  const [role, setRole] = useState<string>('');
  const [scope, setScope] = useState<BotScope>('workspace');
  const [previewState, setPreviewState] = useState<BotRuntimeState>('idle');
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState<boolean>(false);

  const selectedProvider = providers.find((p) => p.id === cliProvider);
  const selectedIsLm = isVsCodeLmProvider(selectedProvider);

  const loadCreateDefaults = () => {
    const preset = ALL_BOT_AVATAR_PRESETS[sessions.length % ALL_BOT_AVATAR_PRESETS.length];
    setEditingId(null);
    setName('');
    setAvatar(preset);
    setAccentColor(BLOB_DEFAULT_COLORS[preset]);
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
        : found.config.cliProvider === 'copilot'
          ? 'A extensão GitHub Copilot Chat não foi detectada no VS Code. Instale-a ou escolha outro provedor disponível.'
          : `O CLI anterior (${found.config.cliProvider}) não foi detectado no PATH (CMD). Selecione um provedor disponível.`,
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
    if (selectedIsLm && flag.startsWith('--model ')) {
      setFlags(flag);
      return;
    }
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
      setFormError('Nenhum provedor disponível selecionado. Instale um CLI ou a extensão GitHub Copilot Chat e re-escaneie.');
      return;
    }

    const providerObj = providers.find((p) => p.id === cliProvider);
    if (!providerObj || !providerObj.available) {
      setFormError(`O provedor "${cliProvider}" não está disponível.`);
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

  const flagSuggestions: readonly string[] = selectedIsLm
    ? (selectedProvider?.availableModels?.slice(0, 4).map((m) => `--model ${m}`) ?? [
        '--model gpt-4o',
      ])
    : CLI_FLAG_PRESETS;

  return (
    <div
      className="overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Provedores Detectados e Gerenciador de Bots"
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
            <h2 className="modal-title">Provedores Detectados &amp; Gerenciador de Bots</h2>
            <p className="modal-subtitle">
              CLIs nativos via CMD/PTY e GitHub Copilot via extensão oficial do VS Code (`vscode.lm`).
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
          {/* Section 1: CLI & Extension Auto-Discovery (RF01) */}
          <section>
            <div className="section-header-row">
              <h3 className="section-label">
                Provedores no Sistema ({availableProviders.length} de {providers.length} disponíveis)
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
                Re-escanear
              </button>
            </div>

            <div className="cli-grid">
              {providers.map((provider) => {
                const isLm = isVsCodeLmProvider(provider);
                return (
                  <div
                    key={provider.id}
                    className={`cli-card ${provider.available ? 'is-available' : 'is-unavailable'} ${
                      isLm ? 'is-lm' : ''
                    }`}
                    title={
                      isLm
                        ? provider.available
                          ? `${provider.displayName} via Extensão VS Code (${provider.extensionId ?? 'github.copilot-chat'})`
                          : 'Instale a extensão GitHub Copilot Chat no VS Code para habilitar.'
                        : provider.available
                          ? `${provider.displayName}\nCaminho: ${provider.resolvedPath ?? provider.spawnCommand ?? ''}${provider.version ? `\nVersão: ${provider.version}` : ''}`
                          : `Binários no PATH (CMD): ${provider.binaryCandidates.join(', ')}`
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

                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                      <span className={`transport-pill ${isLm ? 'is-lm' : 'is-pty'}`}>
                        {isLm ? 'Extensão VS Code' : 'CLI Nativo (CMD/PTY)'}
                      </span>
                    </div>

                    {isLm ? (
                      provider.available ? (
                        provider.availableModels && provider.availableModels.length > 0 ? (
                          <div className="cli-card-models">
                            {provider.availableModels.slice(0, 3).map((m) => (
                              <span key={m} className="model-chip">
                                {m}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="cli-card-detail">
                            {provider.resolvedPath ?? 'vscode://github.copilot-chat'}
                          </span>
                        )
                      ) : (
                        <span className="cli-card-detail" style={{ whiteSpace: 'normal' }}>
                          Instale a extensão GitHub Copilot Chat
                        </span>
                      )
                    ) : (
                      <>
                        <span className="cli-card-detail">
                          {provider.available
                            ? provider.version || provider.resolvedPath || provider.binaryCandidates[0]
                            : `PATH: ${provider.binaryCandidates.join(' | ')}`}
                        </span>
                        {provider.available && provider.resolvedPath && (
                          <span className="cli-card-detail" style={{ opacity: 0.72 }}>
                            {provider.resolvedPath}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Section 2: Bots CRUD + Live Organic Blob Configurator (RF03) */}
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
                    const prov = providers.find((p) => p.id === session.config.cliProvider);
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
                          showStateBadge={false}
                        />
                        <div className="bot-list-item-info">
                          <span className="bot-handle">{session.config.name}</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                            <span className={`cli-badge cli-${session.config.cliProvider}`}>
                              {isVsCodeLmProvider(prov) ? 'COPILOT EXT' : session.config.cliProvider}
                            </span>
                            <span className="form-hint">{session.config.scope}</span>
                            {!session.cliAvailable && (
                              <span
                                className="availability-badge is-unavailable"
                                title="Provedor indisponível"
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
                {/* Interactive Live Organic Blob Preview */}
                <div className="avatar-preview-stage">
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
                    size={70}
                  />
                  <div className="avatar-preview-meta">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
                      <span className="bot-handle" style={{ fontSize: '14px' }}>
                        {normalizeHandlePreview(name || 'novo-bot')}
                      </span>
                      {cliProvider && (
                        <span className={`cli-badge cli-${cliProvider}`}>
                          {selectedIsLm ? 'COPILOT EXT' : cliProvider}
                        </span>
                      )}
                    </div>
                    <div className="preview-state-pills" role="group" aria-label="Prévia de estado">
                      {(
                        [
                          { state: 'idle', label: 'Online' },
                          { state: 'working', label: 'Respondendo' },
                          { state: 'waiting_input', label: 'Aguardando ?' },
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

                {/* Organic Blob Preset Selector */}
                <div className="form-field">
                  <span className="form-label">Personagem do Bot</span>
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
                          size={32}
                          showStateBadge={false}
                        />
                        <span>{AVATAR_PRESET_LABELS[preset]}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Vibrant Blob Color Swatches */}
                <div className="form-field">
                  <span className="form-label">Cor do Personagem</span>
                  <div className="color-swatch-row">
                    {BLOB_COLOR_PALETTE.map((hex) => (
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
                        width: 24,
                        height: 22,
                        padding: 0,
                        border: '1px solid var(--border-subtle)',
                        borderRadius: 6,
                        background: 'transparent',
                        cursor: 'pointer',
                      }}
                    />
                  </div>
                </div>

                {/* Provider Selector (RF01: blocks unavailable CLIs / uninstalled Copilot extension) */}
                <div className="form-field">
                  <span className="form-label">Provedor (somente disponíveis)</span>
                  <div className="provider-picker-grid">
                    {providers.map((provider) => {
                      const selected = cliProvider === provider.id;
                      const isLm = isVsCodeLmProvider(provider);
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
                              : isLm
                                ? 'Instale a extensão GitHub Copilot Chat no VS Code'
                                : `${provider.displayName} não instalado no PATH (bloqueado por RF01)`
                          }
                        >
                          <span className="cli-card-name" style={{ fontSize: '11.5px' }}>
                            {provider.displayName}
                          </span>
                          <span className="form-hint">
                            {isLm ? 'Extensão VS Code' : 'CLI CMD/PTY'}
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

                {/* Flags / Copilot Model Selection */}
                <div className="form-field">
                  <label className="form-label" htmlFor="bot-flags-input">
                    {selectedIsLm
                      ? 'Modelo preferencial do GitHub Copilot (opcional)'
                      : 'Flags de Inicialização CMD/PTY (opcionais)'}
                  </label>
                  <input
                    id="bot-flags-input"
                    type="text"
                    className="form-input is-mono"
                    value={flags}
                    onChange={(e) => setFlags(e.target.value)}
                    placeholder={
                      selectedIsLm
                        ? 'ex.: --model gpt-4o (ou use /model na conversa)'
                        : 'ex.: --model sonnet --dangerously-skip-permissions'
                    }
                  />
                  <div className="preview-state-pills">
                    {flagSuggestions.map((flag) => (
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
                    Nenhum provedor disponível. Instale um CLI compatível (Claude, Codex, Antigravity, Devin) no PATH ou a extensão GitHub Copilot Chat no VS Code e clique em &ldquo;Re-escanear&rdquo;.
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
