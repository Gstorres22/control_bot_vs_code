import React, { useEffect, useState } from 'react';
import {
  MEMORY_FILE_NAMES,
  type MemoryFileName,
  type MemorySnapshot,
} from '@shared/types';

export interface MemoryDrawerProps {
  isOpen: boolean;
  memory: MemorySnapshot;
  onClose: () => void;
  onRefresh: () => void;
  onSaveFile: (file: MemoryFileName, content: string) => void;
  onOpenInEditor: (file: MemoryFileName) => void;
}

function getFileContent(memory: MemorySnapshot, file: MemoryFileName): string {
  switch (file) {
    case 'contexto_geral.md':
      return memory.contextoGeral;
    case 'handoffs.log':
      return memory.handoffsLog;
    case 'pendencias.md':
      return memory.pendencias;
  }
}

function formatUpdatedAt(ts: number): string {
  if (!ts) {
    return '—';
  }
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export const MemoryDrawer: React.FC<MemoryDrawerProps> = ({
  isOpen,
  memory,
  onClose,
  onRefresh,
  onSaveFile,
  onOpenInEditor,
}) => {
  const [activeFile, setActiveFile] = useState<MemoryFileName>('contexto_geral.md');
  const [draft, setDraft] = useState<string>(getFileContent(memory, 'contexto_geral.md'));
  const [isDirty, setIsDirty] = useState<boolean>(false);

  const remoteContent = getFileContent(memory, activeFile);

  // Keep draft synchronized with live disk snapshot when user hasn't modified it locally
  useEffect(() => {
    if (!isDirty) {
      setDraft(remoteContent);
    }
  }, [remoteContent, isDirty]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty) {
          onSaveFile(activeFile, draft);
          setIsDirty(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, isDirty, activeFile, draft, onSaveFile]);

  if (!isOpen) {
    return null;
  }

  const handleSelectTab = (file: MemoryFileName) => {
    setActiveFile(file);
    setDraft(getFileContent(memory, file));
    setIsDirty(false);
  };

  const handleSave = () => {
    onSaveFile(activeFile, draft);
    setIsDirty(false);
  };

  const handleDiscard = () => {
    setDraft(remoteContent);
    setIsDirty(false);
  };

  const hasExternalUpdate = isDirty && draft !== remoteContent;

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Inspetor de memória compartilhada .memoria"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <aside className="drawer-panel">
        {/* Drawer Header */}
        <div className="modal-header">
          <div className="modal-title-block">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h2 className="modal-title" style={{ fontFamily: 'var(--font-mono)' }}>
                .memoria/
              </h2>
              <span
                className={`git-shield-pill ${
                  memory.gitExcluded ? 'is-protected' : 'is-unprotected'
                }`}
                title={
                  memory.gitExcluded
                    ? 'A pasta .memoria/ está listada em .git/info/exclude e nunca suja o git status.'
                    : 'Pasta .memoria/ ainda não foi adicionada ao .git/info/exclude (ou workspace não é um repositório Git).'
                }
              >
                {memory.gitExcluded
                  ? '✓ Protegido em .git/info/exclude'
                  : '⚠ Não excluído no Git'}
              </span>
            </div>
            <p className="modal-subtitle">
              Memória compartilhada local entre todos os CLIs (RF04).
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <button
              type="button"
              className="btn-icon"
              onClick={onRefresh}
              title="Recarregar arquivos de .memoria/ do disco"
              aria-label="Recarregar .memoria"
            >
              ↻
            </button>
            <button
              type="button"
              className="btn-icon"
              onClick={onClose}
              title="Fechar painel (Esc)"
              aria-label="Fechar .memoria"
            >
              ✕
            </button>
          </div>
        </div>

        {/* File Tabs */}
        <div className="drawer-tabs" role="tablist" aria-label="Arquivos em .memoria/">
          {MEMORY_FILE_NAMES.map((file) => (
            <button
              key={file}
              type="button"
              role="tab"
              aria-selected={activeFile === file}
              className={`drawer-tab ${activeFile === file ? 'is-active' : ''}`}
              onClick={() => handleSelectTab(file)}
            >
              {file}
              {activeFile === file && isDirty ? ' •' : ''}
            </button>
          ))}
        </div>

        {/* Inline Editor */}
        <div className="drawer-editor-wrap">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <span className="form-hint" style={{ fontFamily: 'var(--font-mono)' }}>
              .memoria/{activeFile} · Atualizado às {formatUpdatedAt(memory.updatedAt)}
            </span>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: '4px 9px', fontSize: '11px' }}
              onClick={() => onOpenInEditor(activeFile)}
            >
              Abrir no Editor do VS Code
            </button>
          </div>

          {hasExternalUpdate && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                padding: '6px 9px',
                borderRadius: '6px',
                background: 'rgba(56, 189, 248, 0.1)',
                border: '1px solid rgba(56, 189, 248, 0.3)',
                fontSize: '11px',
                color: '#bae6fd',
              }}
            >
              <span>Alterações locais não salvas (Ctrl+S para gravar).</span>
              <button
                type="button"
                className="mini-pill-btn"
                onClick={handleDiscard}
              >
                Recarregar do disco
              </button>
            </div>
          )}

          <textarea
            className="memory-editor"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setIsDirty(e.target.value !== remoteContent);
            }}
            spellCheck={false}
            aria-label={`Conteúdo de .memoria/${activeFile}`}
          />
        </div>

        {/* Footer */}
        <div className="drawer-footer">
          <span className="form-hint">
            {memory.initialized
              ? `${draft.split('\n').length} linhas · Ctrl+S para salvar`
              : 'Workspace sem .memoria/ inicializada'}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleDiscard}
              disabled={!isDirty}
            >
              Descartar
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={handleSave}
              disabled={!isDirty}
            >
              Salvar
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
};
