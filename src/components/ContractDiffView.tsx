import { useEffect, useMemo, useRef, useState } from 'react';
import { restoreFromVault } from '../lib/piiRedactor';
import {
  compileRedlinedDocument,
  computeWordDiff,
  type ClauseRedlineDecision
} from '../lib/redlineDiff';
import type { IngestedFormatLabel } from '../lib/documentIngestor';
import type { RedactionResult, RiskClause } from '../types/analysis';

interface ContractDiffViewProps {
  redaction: RedactionResult;
  clauses: RiskClause[];
  decisions: Record<string, ClauseRedlineDecision>;
  restoreVaultForView: boolean;
  onToggleRestoreVault: (next: boolean) => void;
  includeSignature: boolean;
  onToggleIncludeSignature: (next: boolean) => void;
  signatureDataUrl: string | null;
  onSignatureChange: (next: string | null) => void;
  onExport?: () => void;
  onCopyMarkdown?: () => void;
  exportCopied?: boolean;
  downloadLabel?: string;
  canSignPdf?: boolean;
  onSignDocument?: () => void;
  documentFormat?: IngestedFormatLabel | null;
  originalBuffer?: ArrayBuffer;
}

export function ContractDiffView({
  redaction,
  clauses,
  decisions,
  restoreVaultForView,
  onToggleRestoreVault,
  onExport,
  onCopyMarkdown,
  exportCopied = false,
  downloadLabel = 'Download .md',
  canSignPdf = false,
  onSignDocument
}: ContractDiffViewProps) {
  const [displayMode, setDisplayMode] = useState<'diff' | 'clean'>('clean');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [editIndex, setEditIndex] = useState(0);
  const docBoxRef = useRef<HTMLDivElement | null>(null);

  const jumpToEdit = (delta: -1 | 1) => {
    if (displayMode !== 'diff') {
      setDisplayMode('diff');
    }
    requestAnimationFrame(() => {
      const container = docBoxRef.current;
      if (!container) return;
      const edits = container.querySelectorAll<HTMLElement>('.diff-del, .diff-ins');
      if (edits.length === 0) return;
      const nextIdx = (editIndex + delta + edits.length) % edits.length;
      setEditIndex(nextIdx);
      edits[nextIdx]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const compiled = useMemo(
    () => compileRedlinedDocument(redaction.redactedText, clauses, decisions),
    [redaction.redactedText, clauses, decisions]
  );
  const hasChanges = compiled.appliedCount > 0;

  useEffect(() => {
    if (displayMode !== 'diff' || !hasChanges) return;
    setEditIndex(0);
    const raf = requestAnimationFrame(() => {
      const container = docBoxRef.current;
      if (!container) return;
      const firstEdit = container.querySelector<HTMLElement>('.diff-del, .diff-ins');
      firstEdit?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(raf);
  }, [displayMode, hasChanges]);

  const displayedOriginal = useMemo(
    () =>
      restoreVaultForView
        ? restoreFromVault(redaction.redactedText, redaction.vault)
        : redaction.redactedText,
    [redaction.redactedText, redaction.vault, restoreVaultForView]
  );

  const displayedCompiled = useMemo(
    () =>
      restoreVaultForView
        ? restoreFromVault(compiled.compiledText, redaction.vault)
        : compiled.compiledText,
    [compiled.compiledText, redaction.vault, restoreVaultForView]
  );

  const diffSegments = useMemo(
    () => computeWordDiff(displayedOriginal, displayedCompiled),
    [displayedOriginal, displayedCompiled]
  );

  return (
    <section
      className="panel-card diff-view-card"
      aria-label="Final Document"
    >
      <div className="panel-header-row">
        <div>
          <span className="telemetry-label">Step 2 · Ready to Export</span>
          <h3>Final Document</h3>
          <p className="muted-sm">
            {compiled.appliedCount} accepted · {compiled.rejectedCount} dismissed ·{' '}
            {compiled.pendingCount} pending
          </p>
        </div>

        <div className="vault-actions-row">
          <label
            className="checkbox-field"
            data-tooltip="Replaces hidden placeholders like [EMAIL_1] with your real info on this device"
          >
            <input
              type="checkbox"
              checked={restoreVaultForView}
              onChange={(e) => onToggleRestoreVault(e.target.checked)}
            />
            <span>Include Private Details</span>
          </label>
          <label
            className={`checkbox-field${!hasChanges ? ' is-disabled' : ''}`}
            data-tooltip={!hasChanges ? 'There were no changes made' : undefined}
            title={!hasChanges ? 'There were no changes made' : undefined}
          >
            <input
              type="checkbox"
              checked={hasChanges && displayMode === 'diff'}
              disabled={!hasChanges}
              onChange={(e) => setDisplayMode(e.target.checked ? 'diff' : 'clean')}
            />
            <span>Show changes</span>
          </label>
        </div>
      </div>

      {hasChanges && displayMode === 'diff' && (
        <div
          className="edit-nav-row no-print"
          style={{
            display: 'flex',
            gap: '8px',
            marginBottom: '8px',
            justifyContent: 'flex-end'
          }}
        >
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: '4px 10px', fontSize: '12px' }}
            onClick={() => jumpToEdit(-1)}
          >
            ← Previous Edit
          </button>
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: '4px 10px', fontSize: '12px' }}
            onClick={() => jumpToEdit(1)}
          >
            Next Edit →
          </button>
        </div>
      )}

      {displayMode === 'diff' ? (
        <div
          ref={docBoxRef}
          className="diff-document-box mono"
          role="region"
          aria-label="Word-level redline diff"
        >
          {diffSegments.map((seg, idx) => {
            const segKey = `${idx}-${seg.kind}`;
            if (seg.kind === 'delete') {
              return (
                <del key={segKey} className="diff-del">
                  {seg.text}
                </del>
              );
            }
            if (seg.kind === 'insert') {
              return (
                <ins key={segKey} className="diff-ins">
                  {seg.text}
                </ins>
              );
            }
            return <span key={segKey}>{seg.text}</span>;
          })}
        </div>
      ) : (
        <pre
          className="diff-document-box mono"
          aria-label="Compiled redlined document"
        >
          {displayedCompiled}
        </pre>
      )}

      {(onExport || canSignPdf) && (
        <div
          className="diff-export-footer no-print"
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '12px',
            marginTop: '12px'
          }}
        >
          {canSignPdf && onSignDocument && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onSignDocument}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
              <span>Sign Document</span>
            </button>
          )}
          {onExport && (
            <div className="export-menu-wrap">
              <div className="split-btn-group">
                <button
                  type="button"
                  className="btn btn-primary split-btn-main"
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExport();
                  }}
                >
                  Export Final Document
                </button>
                <button
                  type="button"
                  className="btn btn-primary split-btn-caret"
                  onClick={() => setExportMenuOpen((prev) => !prev)}
                  aria-expanded={exportMenuOpen}
                  aria-label="More export formats"
                >
                  ▾
                </button>
              </div>
              {exportMenuOpen && (
                <div className="export-menu" role="menu">
                  {onCopyMarkdown && (
                    <button
                      type="button"
                      onClick={() => {
                        onCopyMarkdown();
                        setExportMenuOpen(false);
                      }}
                    >
                      {exportCopied ? 'Copied Markdown' : 'Copy Markdown'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      onExport();
                      setExportMenuOpen(false);
                    }}
                  >
                    {downloadLabel}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setExportMenuOpen(false);
                      window.print();
                    }}
                  >
                    Print PDF
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
