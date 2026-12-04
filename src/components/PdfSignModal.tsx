import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent
} from 'react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PrivateProfile } from '../lib/privateProfile';
import { formatDateWithPreference } from '../lib/privateProfile';
import {
  detectSignatureCandidates,
  detectSignatureFieldsWithAI,
  exportSignedPdf,
  mergeDetectedFields,
  triggerPdfDownload,
  type PdfBox,
  type PdfFieldKind,
  type SignatureCandidate
} from '../lib/pdfSigner';
import { initializeFirebaseServices } from '../lib/firebaseClient';
import {
  cropTransparentSignatureDataUrl,
  extractTransparentSignature
} from '../lib/signatureProcessor';
import type { HybridPolicyMode } from '../types/analysis';

interface PdfSignModalProps {
  open: boolean;
  onClose: () => void;
  pdfBytes: ArrayBuffer;
  filename: string;
  profile: PrivateProfile;
  policyMode?: HybridPolicyMode;
  onUpdateSignature: (signatureDataUrl: string) => void;
}

interface PageMetrics {
  widthPts: number;
  heightPts: number;
  scale: number;
}

type InteractionMode =
  | { type: 'create'; startX: number; startY: number; curX: number; curY: number }
  | { type: 'pan'; startX: number; startY: number; scrollLeft: number; scrollTop: number }
  | { type: 'move'; id: string; startX: number; startY: number; origBox: PdfBox }
  | { type: 'resize'; id: string; startX: number; startY: number; origBox: PdfBox };

const ZOOM_LEVELS = [0.75, 1, 1.25, 1.5, 2] as const;

interface PartyOption {
  id: string;
  label: string;
}

function assignParties(fields: SignatureCandidate[]): {
  parties: PartyOption[];
  fieldPartyMap: Map<string, string>;
} {
  const sigFields = fields.filter((f) => f.kind === 'signature' && !f.id.startsWith('custom-'));
  const fieldPartyMap = new Map<string, string>();
  if (sigFields.length <= 1) {
    return { parties: [], fieldPartyMap };
  }

  const parties: PartyOption[] = sigFields.map((s, idx) => ({
    id: `party-${idx}`,
    label: `Party ${idx + 1} (Page ${s.pageIndex + 1})`
  }));

  for (const f of fields) {
    if (f.id.startsWith('custom-')) continue;
    const samePageSigs = sigFields
      .map((s, idx) => ({ s, idx }))
      .filter(({ s }) => s.pageIndex === f.pageIndex);
    const pool = samePageSigs.length > 0 ? samePageSigs : sigFields.map((s, idx) => ({ s, idx }));
    let bestIdx = pool[0].idx;
    let bestDist = Infinity;
    for (const { s, idx } of pool) {
      const dist = Math.hypot(f.x - s.x, f.y - s.y);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
    }
    fieldPartyMap.set(f.id, `party-${bestIdx}`);
  }

  return { parties, fieldPartyMap };
}

function getFieldValueFromProfile(
  kind: PdfFieldKind,
  profile: PrivateProfile,
  formattedDate: string
): string {
  switch (kind) {
    case 'date':
      return formattedDate;
    case 'name':
      return profile.fullName;
    case 'email':
      return profile.email;
    case 'phone':
      return profile.phone;
    case 'company':
      return profile.company;
    case 'title':
      return profile.title;
    case 'address':
      return profile.address;
    case 'signature':
      return '';
  }
}

export function PdfSignModal({
  open,
  onClose,
  pdfBytes,
  filename,
  profile,
  policyMode = 'prefer_on_device',
  onUpdateSignature
}: PdfSignModalProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [zoom, setZoom] = useState<number>(1);
  const [isCreatingField, setIsCreatingField] = useState(false);
  const [selectedPartyId, setSelectedPartyId] = useState<string>('party-0');
  const [pageMetrics, setPageMetrics] = useState<PageMetrics>({
    widthPts: 612,
    heightPts: 792,
    scale: 1
  });
  const [fields, setFields] = useState<SignatureCandidate[]>([]);
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
  const [interaction, setInteraction] = useState<InteractionMode | null>(null);
  const [includeDate, setIncludeDate] = useState(true);
  const [isDetecting, setIsDetecting] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [croppedSignatureDataUrl, setCroppedSignatureDataUrl] = useState<string | null>(
    profile.signatureDataUrl
  );

  useEffect(() => {
    if (!open || !profile.signatureDataUrl) {
      setCroppedSignatureDataUrl(profile.signatureDataUrl);
      return;
    }

    let cancelled = false;
    cropTransparentSignatureDataUrl(profile.signatureDataUrl)
      .then((cropped) => {
        if (!cancelled) {
          setCroppedSignatureDataUrl(cropped);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCroppedSignatureDataUrl(profile.signatureDataUrl);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, profile.signatureDataUrl]);

  const formattedDate = formatDateWithPreference(
    new Date(),
    profile.dateFormat
  );

  // Detect candidate signature/date/name/contact fields on open
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setIsDetecting(true);
    setError(null);

    const applyDetectedFields = (found: SignatureCandidate[]) => {
      setFields(found);
      const preferred =
        found.find((c) => c.kind === 'signature') ?? found[0] ?? null;
      if (preferred) {
        setSelectedFieldId(preferred.id);
        setPageIndex(preferred.pageIndex);
      } else {
        setSelectedFieldId(null);
      }
    };

    (async () => {
      try {
        const baseline = await detectSignatureCandidates(pdfBytes);
        if (cancelled) return;
        applyDetectedFields(baseline);

        const isOnline =
          typeof navigator === 'undefined' ? true : navigator.onLine !== false;
        if (!isOnline && policyMode === 'only_in_cloud') return;

        try {
          const services = await initializeFirebaseServices();
          if (cancelled || !services) {
            return;
          }

          const model = services.getHybridModel(
            policyMode,
            'pdf_field_detection'
          );
          const aiFields = await detectSignatureFieldsWithAI(
            pdfBytes,
            async (prompt) => {
              const result = await model.generateContent(prompt);
              return result.response.text();
            }
          );
          if (!cancelled && aiFields.length > 0) {
            applyDetectedFields(mergeDetectedFields(baseline, aiFields));
          }
        } catch {
          // Cloud AI is optional; keep local heuristic baseline
        }
      } catch (err) {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Failed to scan PDF for signature lines.'
        );
      } finally {
        if (!cancelled) setIsDetecting(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, pdfBytes]);

  // Render current PDF page onto canvas
  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    const renderPage = async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

        const loadingTask = pdfjs.getDocument({
          data: new Uint8Array(pdfBytes.slice(0))
        });
        const pdf = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }

        const safeIndex = Math.min(Math.max(0, pageIndex), pdf.numPages - 1);
        const page = await pdf.getPage(safeIndex + 1);
        const baseViewport = page.getViewport({ scale: 1 });
        const targetWidth = 560 * zoom;
        const scale = targetWidth / baseViewport.width;
        const viewport = page.getViewport({ scale });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) {
          void loadingTask.destroy();
          return;
        }

        const context = canvas.getContext('2d');
        if (!context) {
          void loadingTask.destroy();
          return;
        }

        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        setPageMetrics({
          widthPts: baseViewport.width,
          heightPts: baseViewport.height,
          scale
        });

        await page.render({
          canvas,
          canvasContext: context,
          viewport
        }).promise;
        void loadingTask.destroy();
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Failed to render PDF page.'
          );
        }
      }
    };

    void renderPage();
    return () => {
      cancelled = true;
    };
  }, [open, pdfBytes, pageIndex, zoom]);

  if (!open) return null;

  const pdfBoxToCanvasRect = (box: PdfBox) => {
    const { heightPts, scale } = pageMetrics;
    return {
      left: box.x * scale,
      top: (heightPts - box.y - box.height) * scale,
      width: box.width * scale,
      height: box.height * scale
    };
  };

  const canvasRectToPdfBox = (
    left: number,
    top: number,
    width: number,
    height: number
  ): PdfBox => {
    const { heightPts, scale } = pageMetrics;
    const wPts = Math.max(24, width / scale);
    const hPts = Math.max(16, height / scale);
    return {
      x: Math.max(0, left / scale),
      y: Math.max(0, heightPts - (top + height) / scale),
      width: wPts,
      height: hPts
    };
  };

  const getRelativePoint = (e: ReactMouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(Math.max(0, e.clientX - rect.left), rect.width),
      y: Math.min(Math.max(0, e.clientY - rect.top), rect.height)
    };
  };

  const handleCanvasMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (isCreatingField) {
      const pt = getRelativePoint(e);
      setInteraction({
        type: 'create',
        startX: pt.x,
        startY: pt.y,
        curX: pt.x,
        curY: pt.y
      });
      return;
    }
    if (zoom > 1 && canvasWrapRef.current) {
      setInteraction({
        type: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        scrollLeft: canvasWrapRef.current.scrollLeft,
        scrollTop: canvasWrapRef.current.scrollTop
      });
    }
  };

  const handleFieldMouseDown = (
    e: ReactMouseEvent<HTMLDivElement>,
    field: SignatureCandidate,
    mode: 'move' | 'resize'
  ) => {
    e.stopPropagation();
    setSelectedFieldId(field.id);
    const pt = getRelativePoint(
      e as unknown as ReactMouseEvent<HTMLDivElement>
    );
    // Use canvas parent coordinates via clientX/clientY
    const parentRect =
      canvasRef.current?.getBoundingClientRect() ??
      e.currentTarget.parentElement?.getBoundingClientRect();
    const relX = parentRect ? e.clientX - parentRect.left : pt.x;
    const relY = parentRect ? e.clientY - parentRect.top : pt.y;

    setInteraction({
      type: mode,
      id: field.id,
      startX: relX,
      startY: relY,
      origBox: { x: field.x, y: field.y, width: field.width, height: field.height }
    });
  };

  const handleOverlayMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!interaction) return;
    if (interaction.type === 'pan') {
      if (canvasWrapRef.current) {
        canvasWrapRef.current.scrollLeft =
          interaction.scrollLeft - (e.clientX - interaction.startX);
        canvasWrapRef.current.scrollTop =
          interaction.scrollTop - (e.clientY - interaction.startY);
      }
      return;
    }
    const pt = getRelativePoint(e);

    if (interaction.type === 'create') {
      setInteraction({ ...interaction, curX: pt.x, curY: pt.y });
      return;
    }

    const dxPts = (pt.x - interaction.startX) / pageMetrics.scale;
    const dyPts = (pt.y - interaction.startY) / pageMetrics.scale;

    setFields((prev) =>
      prev.map((f) => {
        if (f.id !== interaction.id) return f;
        if (interaction.type === 'move') {
          return {
            ...f,
            x: Math.max(0, Math.min(pageMetrics.widthPts - f.width, interaction.origBox.x + dxPts)),
            y: Math.max(0, Math.min(pageMetrics.heightPts - f.height, interaction.origBox.y - dyPts))
          };
        }
        // resize (bottom-right handle: increases width, decreases y while increasing height)
        const newWidth = Math.max(24, interaction.origBox.width + dxPts);
        const newHeight = Math.max(16, interaction.origBox.height + dyPts);
        const newY = Math.max(0, interaction.origBox.y - (newHeight - interaction.origBox.height));
        return {
          ...f,
          width: newWidth,
          height: newHeight,
          y: newY
        };
      })
    );
  };

  const handleOverlayMouseUp = () => {
    if (!interaction) return;
    if (interaction.type === 'create') {
      const left = Math.min(interaction.startX, interaction.curX);
      const top = Math.min(interaction.startY, interaction.curY);
      const width = Math.abs(interaction.curX - interaction.startX);
      const height = Math.abs(interaction.curY - interaction.startY);
      if (width >= 18 && height >= 12) {
        const box = canvasRectToPdfBox(left, top, width, height);
        const newField: SignatureCandidate = {
          id: `custom-${Date.now()}`,
          pageIndex,
          label: `Page ${pageIndex + 1}: Custom Signature`,
          kind: 'signature',
          ...box
        };
        setFields((prev) => [...prev, newField]);
        setSelectedFieldId(newField.id);
      }
      setIsCreatingField(false);
    }
    setInteraction(null);
  };

  const handleDeleteField = (id: string) => {
    setFields((prev) => prev.filter((f) => f.id !== id));
    if (selectedFieldId === id) {
      setSelectedFieldId(null);
    }
  };

  const handleSignatureUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    try {
      const transparentPng = await extractTransparentSignature(file);
      onUpdateSignature(transparentPng);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to process signature image.'
      );
    } finally {
      e.target.value = '';
    }
  };

  const { parties, fieldPartyMap } = assignParties(fields);
  const activeFields =
    parties.length <= 1 || selectedPartyId === 'all'
      ? fields
      : fields.filter(
          (f) => f.id.startsWith('custom-') || fieldPartyMap.get(f.id) === selectedPartyId
        );

  const affectedPages = Array.from(new Set(activeFields.map((f) => f.pageIndex))).sort(
    (a, b) => a - b
  );
  const effectivePageIndex =
    affectedPages.length > 0 && !affectedPages.includes(pageIndex)
      ? affectedPages[0]
      : pageIndex;

  const handleExport = async () => {
    const hasSignatureField = activeFields.some((f) => f.kind === 'signature');
    if (hasSignatureField && !croppedSignatureDataUrl) {
      setError('Please upload a signature image first.');
      return;
    }
    if (activeFields.length === 0) {
      setError('Add or detect at least one field on the PDF before exporting.');
      return;
    }

    setIsExporting(true);
    setError(null);
    try {
      const fieldPlacements = activeFields
        .filter((f) => includeDate || f.kind !== 'date')
        .map((f) => ({
          kind: f.kind,
          pageIndex: f.pageIndex,
          box: { x: f.x, y: f.y, width: f.width, height: f.height },
          textValue: getFieldValueFromProfile(f.kind, profile, formattedDate)
        }));

      const signedBytes = await exportSignedPdf({
        pdfBytes,
        signatureDataUrl: croppedSignatureDataUrl,
        fields: fieldPlacements
      });
      triggerPdfDownload(signedBytes, filename);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export signed PDF.');
    } finally {
      setIsExporting(false);
    }
  };

  const pageFields = activeFields.filter((f) => f.pageIndex === effectivePageIndex);
  const currentFieldIdx = activeFields.findIndex((f) => f.id === selectedFieldId);
  const zoomIdx = ZOOM_LEVELS.indexOf(zoom as (typeof ZOOM_LEVELS)[number]);
  const toolbarHint = isCreatingField
    ? 'Drag on page to add a field'
    : zoom > 1
      ? 'Drag on page to navigate'
      : '';
  const createRect =
    interaction?.type === 'create'
      ? {
          left: Math.min(interaction.startX, interaction.curX),
          top: Math.min(interaction.startY, interaction.curY),
          width: Math.abs(interaction.curX - interaction.startX),
          height: Math.abs(interaction.curY - interaction.startY)
        }
      : null;

  return (
    <div
      className="pdf-sign-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Sign and Auto-Fill PDF"
    >
      <div className={`pdf-sign-modal${isCreatingField ? ' is-creating' : ''}`}>
        <div className="pdf-sign-header">
          <div className="pdf-sign-header-text">
            <h2 className="pdf-sign-title">Sign &amp; Auto-Fill PDF</h2>
            <p className="pdf-sign-subtitle">
              {filename} — Click + in Fields on Document to add a signature box, or drag/resize detected fields.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-secondary pdf-sign-close-btn"
          >
            Close
          </button>
        </div>

        <div className="pdf-sign-body">
          <div className="pdf-sign-canvas-col">
            <div className="pdf-sign-toolbar">
              <div className="pdf-sign-pager">
                <button
                  type="button"
                  disabled={activeFields.length === 0 || currentFieldIdx <= 0}
                  onClick={() => {
                    const prevField = activeFields[Math.max(0, currentFieldIdx - 1)];
                    if (prevField) {
                      setSelectedFieldId(prevField.id);
                      setPageIndex(prevField.pageIndex);
                    }
                  }}
                  className="btn-secondary pdf-sign-pager-btn"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={
                    activeFields.length === 0 ||
                    currentFieldIdx >= activeFields.length - 1
                  }
                  onClick={() => {
                    const nextIdx =
                      currentFieldIdx === -1
                        ? 0
                        : Math.min(activeFields.length - 1, currentFieldIdx + 1);
                    const nextField = activeFields[nextIdx];
                    if (nextField) {
                      setSelectedFieldId(nextField.id);
                      setPageIndex(nextField.pageIndex);
                    }
                  }}
                  className="btn-secondary pdf-sign-pager-btn"
                >
                  Next
                </button>
              </div>
              <div className="pdf-sign-toolbar-right">
                {toolbarHint && <span className="pdf-sign-hint">{toolbarHint}</span>}
                <div className="pdf-sign-zoom-controls">
                  <button
                    type="button"
                    disabled={zoomIdx <= 0}
                    onClick={() => setZoom(ZOOM_LEVELS[Math.max(0, zoomIdx - 1)])}
                    className="btn-secondary pdf-sign-pager-btn"
                    title="Zoom out"
                  >
                    −
                  </button>
                  <span className="pdf-sign-zoom-label">{zoom}×</span>
                  <button
                    type="button"
                    disabled={zoomIdx >= ZOOM_LEVELS.length - 1}
                    onClick={() =>
                      setZoom(ZOOM_LEVELS[Math.min(ZOOM_LEVELS.length - 1, zoomIdx + 1)])
                    }
                    className="btn-secondary pdf-sign-pager-btn"
                    title="Zoom in"
                  >
                    +
                  </button>
                </div>
              </div>
            </div>

            <div
              ref={canvasWrapRef}
              className={`pdf-sign-canvas-wrap${isCreatingField ? ' is-creating' : zoom > 1 ? ' is-pannable' : ''}`}
              onMouseDown={handleCanvasMouseDown}
              onMouseMove={handleOverlayMouseMove}
              onMouseUp={handleOverlayMouseUp}
              onMouseLeave={handleOverlayMouseUp}
            >
              <div className="pdf-sign-canvas-stage">
                <canvas ref={canvasRef} className="pdf-sign-canvas" />

              {pageFields.map((field) => {
                const rect = pdfBoxToCanvasRect(field);
                const isSelected = field.id === selectedFieldId;
                const previewText = getFieldValueFromProfile(
                  field.kind,
                  profile,
                  formattedDate
                );

                return (
                  <div
                    key={field.id}
                    onMouseDown={(e) => handleFieldMouseDown(e, field, 'move')}
                    style={{
                      left: `${rect.left}px`,
                      top: `${rect.top}px`,
                      width: `${rect.width}px`,
                      height: `${rect.height}px`
                    }}
                    className={`pdf-sign-field${isSelected ? ' is-selected' : ''}`}
                  >
                    {field.kind === 'signature' && croppedSignatureDataUrl ? (
                      <img
                        src={croppedSignatureDataUrl}
                        alt="Signature"
                        className="pdf-sign-field-img"
                      />
                    ) : (
                      <span className="pdf-sign-field-text">
                        {previewText || field.kind}
                      </span>
                    )}

                    {/* Resize corner handle */}
                    <div
                      onMouseDown={(e) => handleFieldMouseDown(e, field, 'resize')}
                      title="Drag to resize"
                      className="pdf-sign-resize-handle"
                    />
                  </div>
                );
              })}

              {createRect && (
                <div
                  style={{
                    left: `${createRect.left}px`,
                    top: `${createRect.top}px`,
                    width: `${createRect.width}px`,
                    height: `${createRect.height}px`
                  }}
                  className="pdf-sign-create-rect"
                />
              )}
              </div>
            </div>
          </div>

          <div className="pdf-sign-sidebar">
            <div className="pdf-sign-card">
              <div className="pdf-sign-card-header">
                <span className="pdf-sign-card-title">Your Signature</span>
                <label className="pdf-sign-upload-label">
                  Upload PNG/JPG
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleSignatureUpload}
                    className="pdf-sign-hidden-input"
                  />
                </label>
              </div>
              {croppedSignatureDataUrl ? (
                <div className="pdf-sign-preview-box">
                  <img
                    src={croppedSignatureDataUrl}
                    alt="Saved signature"
                    className="pdf-sign-preview-img"
                  />
                </div>
              ) : (
                <p className="pdf-sign-muted-text">
                  No signature saved yet. Upload an image above to stamp it.
                </p>
              )}
            </div>

            {parties.length > 1 && (
              <div className="pdf-sign-card">
                <div className="pdf-sign-card-header">
                  <span className="pdf-sign-card-title">Signing As</span>
                </div>
                <select
                  value={selectedPartyId}
                  onChange={(e) => {
                    const nextParty = e.target.value;
                    setSelectedPartyId(nextParty);
                    const firstForParty = fields.find(
                      (f) => nextParty === 'all' || fieldPartyMap.get(f.id) === nextParty
                    );
                    if (firstForParty) {
                      setSelectedFieldId(firstForParty.id);
                      setPageIndex(firstForParty.pageIndex);
                    }
                  }}
                  className="le-select pdf-sign-party-select"
                >
                  {parties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                  <option value="all">All Parties</option>
                </select>
              </div>
            )}

            <div className="pdf-sign-card">
              <div className="pdf-sign-card-header">
                <span className="pdf-sign-card-title">
                  Fields on Document ({activeFields.length})
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {isDetecting && (
                    <span className="pdf-sign-scanning">Scanning...</span>
                  )}
                  <button
                    type="button"
                    onClick={() => setIsCreatingField(true)}
                    title="Add field"
                    aria-label="Add field"
                    className="pdf-sign-add-btn"
                  >
                    +
                  </button>
                </div>
              </div>

              {activeFields.length === 0 ? (
                <p className="pdf-sign-muted-text">
                  No fields detected. Click + above to place a signature box.
                </p>
              ) : (
                <div className="pdf-sign-field-list">
                  {activeFields.map((f) => {
                    const isSelected = f.id === selectedFieldId;
                    const value = getFieldValueFromProfile(
                      f.kind,
                      profile,
                      formattedDate
                    );
                    return (
                      <div
                        key={f.id}
                        className={`pdf-sign-field-item${isSelected ? ' is-selected' : ''}`}
                        onClick={() => {
                          setSelectedFieldId(f.id);
                          setPageIndex(f.pageIndex);
                        }}
                      >
                        <div className="pdf-sign-field-item-info">
                          <div className="pdf-sign-field-item-label">{f.label}</div>
                          <div className="pdf-sign-field-item-meta">
                            {f.kind.toUpperCase()}
                            {value ? ` · ${value}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteField(f.id);
                          }}
                          title="Delete field"
                          className="pdf-sign-field-delete"
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <label className="pdf-sign-checkbox-row">
              <input
                type="checkbox"
                checked={includeDate}
                onChange={(e) => setIncludeDate(e.target.checked)}
              />
              Auto-fill date fields ({formattedDate})
            </label>

            {error && <div className="pdf-sign-error">{error}</div>}
          </div>
        </div>

        <div className="pdf-sign-footer">
          <button
            type="button"
            onClick={() => {
              if (isCreatingField) {
                setIsCreatingField(false);
                setInteraction(null);
              } else {
                onClose();
              }
            }}
            className="btn-secondary pdf-sign-footer-btn pdf-sign-cancel-btn"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isExporting}
            onClick={handleExport}
            className="btn-primary pdf-sign-footer-btn"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              style={{ marginRight: '6px', verticalAlign: '-2px' }}
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            {isExporting ? 'Exporting...' : 'Download Signed PDF'}
          </button>
        </div>
      </div>
    </div>
  );
}
