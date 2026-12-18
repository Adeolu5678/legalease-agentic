import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent
} from 'react';
import { AgenticWebPanel } from './components/AgenticWebPanel';
import { ClauseCard } from './components/ClauseCard';
import { ClauseNegotiationDrawer } from './components/ClauseNegotiationDrawer';
import { ContractDiffView } from './components/ContractDiffView';
import {
  buildClauseDeltaMap,
  HybridDeltaPanel,
  type AnalysisViewMode
} from './components/HybridDeltaPanel';
import { LocalHistoryDrawer } from './components/LocalHistoryDrawer';
import { PdfSignModal } from './components/PdfSignModal';
import { RedactionDiff } from './components/RedactionDiff';
import { TelemetryBar } from './components/TelemetryBar';
import { SAMPLE_DOCUMENTS } from './data/sampleDocuments';
import { extractPartialClausesFromStream } from './lib/analysisParser';
import type { IngestedDocumentMeta } from './lib/documentIngestor';
import {
  DATE_FORMAT_OPTIONS,
  hasProfileLock,
  loadPrivateProfile,
  loadProfileLock,
  requestExtensionProfileSync,
  savePrivateProfile,
  saveProfileLockFromSync,
  setupProfileLock,
  verifyProfilePasskey,
  verifyProfilePin,
  type DateFormatOption,
  type PrivateProfile,
  type ProfileLockState
} from './lib/privateProfile';
import { extractTransparentSignature } from './lib/signatureProcessor';
import {
  getInitialRuntimeStatus,
  getUnconfiguredRuntimeStatus,
  initializeFirebaseServices,
  warmUpModelCache,
  type FirebaseServicesHandle
} from './lib/firebaseClient';
import {
  negotiateClauseTurn,
  probeChromeNanoAvailability,
  runHybridDocumentAnalysis,
  type ModelFactory
} from './lib/hybridRouter';
import {
  estimateTokenCount,
  redactDocument,
  restoreFromVault
} from './lib/piiRedactor';
import {
  compileRedlinedDocument,
  type ClauseRedlineDecision
} from './lib/redlineDiff';
import {
  buildScanHistoryRecord,
  clearScanHistory,
  deleteScanRecord,
  listScanRecords,
  reconstructReportFromHistory,
  saveScanRecord,
  type ScanHistoryRecord
} from './lib/scanHistory';
import type {
  ChromeNanoAvailability,
  ClauseSeverity,
  DocumentAnalysisResult,
  FirebaseRuntimeStatus,
  HybridExecutionReport,
  HybridPolicyMode,
  InlineAttachment,
  PipelineStage,
  RiskClause
} from './types/analysis';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function parseCustomTermsInput(chips: string[], draft: string): string[] {
  const draftTerms = draft
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  return Array.from(new Set([...chips, ...draftTerms]));
}

function formatBriefMarkdown(
  report: HybridExecutionReport,
  analysis: DocumentAnalysisResult,
  decisions: Record<string, ClauseRedlineDecision>,
  restoreVault: boolean
): string {
  const maybeRestore = (value: string) =>
    restoreVault ? restoreFromVault(value, report.redaction.vault) : value;

  const compiled = compileRedlinedDocument(
    report.redaction.redactedText,
    analysis.clauses,
    decisions
  );

  const lines = [
    `# LegalEase HybridDoc Brief`,
    ``,
    `- **Document Type:** ${analysis.documentType}`,
    `- **Risk Score:** ${analysis.overallRiskScore}/100 (${analysis.riskPosture})`,
    `- **Stage 1 Route:** ${report.triageTelemetry.badge} (${report.triageTelemetry.modelName})`,
    `- **PII Masked Locally:** ${report.redaction.totalMasked}`,
    `- **Export Privacy Mode:** ${
      restoreVault
        ? 'Local PII Vault Restored (Browser-Only)'
        : 'PII-Redacted Safe Copy'
    }`,
    report.escalationTelemetry
      ? `- **Stage 2 Escalation:** ${report.escalationTelemetry.badge} (${report.escalationTelemetry.modelName})`
      : `- **Stage 2 Escalation:** ${report.escalationBlockedReason ?? 'Not requested'}`,
    ``,
    `## Executive Summary`,
    maybeRestore(analysis.executiveSummary),
    ``,
    `## Flagged Risk Clauses`,
    ...analysis.clauses.map((c) => {
      const dec = decisions[c.id];
      const statusLabel = (dec?.status ?? 'pending').toUpperCase();
      const redlineText =
        dec?.customRedline && dec.customRedline.trim().length > 0
          ? dec.customRedline.trim()
          : c.redlineProposal;
      return `### [${c.severity.toUpperCase()}] ${c.title} (${c.category}) — ${statusLabel}\n> ${maybeRestore(c.excerpt)}\n\n- **Risk:** ${maybeRestore(c.rationale)}\n- **Redline:** ${maybeRestore(redlineText)}\n`;
    })
  ];

  if (analysis.crossClauseFindings.length > 0) {
    lines.push(`## Cross-Clause Synthesis`);
    for (const f of analysis.crossClauseFindings) {
      lines.push(
        `### ${f.title}\n- **Involved:** ${f.involvedClauses.join(', ')}\n- **Impact:** ${maybeRestore(f.impact)}\n- **Negotiation Move:** ${maybeRestore(f.negotiationMove)}\n`
      );
    }
  }

  if (compiled.appliedCount > 0) {
    lines.push(
      `## Compiled Redlined Document (${compiled.appliedCount} Accepted Redline${
        compiled.appliedCount === 1 ? '' : 's'
      })`,
      ``,
      maybeRestore(compiled.compiledText)
    );
  }

  return lines.join('\n');
}

export function App() {
  const [workspaceMode, setWorkspaceMode] = useState<'review' | 'agentic'>(() => {
    if (typeof window === 'undefined') return 'review';
    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') === 'agentic' || window.location.hash === '#agentic') {
      return 'agentic';
    }
    return 'review';
  });
  const [documentText, setDocumentText] = useState(SAMPLE_DOCUMENTS[0].content);
  const [selectedSampleId, setSelectedSampleId] = useState(SAMPLE_DOCUMENTS[0].id);
  const [reviewStep, setReviewStep] = useState<'issues' | 'final'>('issues');
  const [privacyDrawerOpen, setPrivacyDrawerOpen] = useState(false);
  const [expandedClauseId, setExpandedClauseId] = useState<string | null>(null);
  const docBodyRef = useRef<HTMLDivElement | null>(null);
  const [selectionPill, setSelectionPill] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);
  const [selectionExplain, setSelectionExplain] = useState<{
    text: string;
    explanation: string;
    loading: boolean;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!expandedClauseId) return;
    const pane = document.querySelector<HTMLElement>('.grammarly-doc-pane');
    const mark = pane?.querySelector<HTMLElement>(
      `mark[data-clause-id="${expandedClauseId}"]`
    );
    if (!pane || !mark) return;
    const paneRect = pane.getBoundingClientRect();
    const markRect = mark.getBoundingClientRect();
    const targetTop =
      pane.scrollTop +
      (markRect.top - paneRect.top) -
      pane.clientHeight / 2 +
      markRect.height / 2;
    pane.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    mark.classList.add('is-pulsing');
    const timer = window.setTimeout(() => {
      mark.classList.remove('is-pulsing');
    }, 900);
    return () => window.clearTimeout(timer);
  }, [expandedClauseId]);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [policyMode, setPolicyMode] =
    useState<HybridPolicyMode>('prefer_on_device');
  const [runCloudEscalation, setRunCloudEscalation] = useState(true);
  const [enableSemanticPii, setEnableSemanticPii] = useState(false);
  const [useSimulatedSandbox, setUseSimulatedSandbox] = useState(false);

  const [customTermChips, setCustomTermChips] = useState<string[]>([]);
  const [customTermDraft, setCustomTermDraft] = useState('');

  const [ingestedMeta, setIngestedMeta] = useState<IngestedDocumentMeta | null>(
    null
  );
  const [ingestedSource, setIngestedSource] = useState<{
    filename: string;
    extension: string;
    originalBuffer?: ArrayBuffer;
  } | null>(null);
  const [inlineAttachments, setInlineAttachments] = useState<InlineAttachment[]>(
    []
  );
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isIngestingFile, setIsIngestingFile] = useState(false);

  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [chromeAvailability, setChromeAvailability] =
    useState<ChromeNanoAvailability>('unsupported');
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [isReprobingNano, setIsReprobingNano] = useState(false);

  const [firebaseHandle, setFirebaseHandle] =
    useState<FirebaseServicesHandle | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<FirebaseRuntimeStatus>(() =>
    getInitialRuntimeStatus()
  );

  const [report, setReport] = useState<HybridExecutionReport | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [activeStage, setActiveStage] = useState<PipelineStage | null>(null);
  const [streamPreview, setStreamPreview] = useState('');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorToastCollapsed, setErrorToastCollapsed] = useState(false);
  const [errorModalOpen, setErrorModalOpen] = useState(false);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!errorMessage) {
      setErrorToastCollapsed(false);
      setErrorModalOpen(false);
      return;
    }
    setErrorToastCollapsed(false);
  }, [errorMessage]);

  useEffect(() => {
    if (!errorMessage || errorModalOpen || errorToastCollapsed) return;
    const timer = window.setTimeout(() => setErrorToastCollapsed(true), 6000);
    return () => window.clearTimeout(timer);
  }, [errorMessage, errorModalOpen, errorToastCollapsed]);

  useEffect(() => {
    if (!cancelNotice) return;
    const timer = window.setTimeout(() => setCancelNotice(null), 10000);
    return () => window.clearTimeout(timer);
  }, [cancelNotice]);

  useEffect(() => {
    if (!isAnalyzing) {
      setElapsedSeconds(0);
      return;
    }
    setElapsedSeconds(0);
    const id = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isAnalyzing]);

  const [partialClauses, setPartialClauses] = useState<
    ReturnType<typeof extractPartialClausesFromStream>
  >([]);
  const lastPartialParseRef = useRef<number>(0);

  useEffect(() => {
    if (!isAnalyzing || !streamPreview) {
      setPartialClauses([]);
      lastPartialParseRef.current = 0;
      return;
    }
    const now = Date.now();
    const elapsed = now - lastPartialParseRef.current;
    if (elapsed >= 150) {
      lastPartialParseRef.current = now;
      setPartialClauses(extractPartialClausesFromStream(streamPreview));
      return;
    }
    const timer = window.setTimeout(() => {
      lastPartialParseRef.current = Date.now();
      setPartialClauses(extractPartialClausesFromStream(streamPreview));
    }, 150 - elapsed);
    return () => window.clearTimeout(timer);
  }, [isAnalyzing, streamPreview]);

  const [analysisViewMode, setAnalysisViewMode] =
    useState<AnalysisViewMode>('merged');
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [summaryOverflows, setSummaryOverflows] = useState(false);
  const summaryRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    const checkOverflow = () => {
      const el = summaryRef.current;
      if (!el) {
        setSummaryOverflows(false);
        return;
      }
      if (!summaryExpanded) {
        setSummaryOverflows(el.scrollHeight > el.clientHeight + 1);
      }
    };
    checkOverflow();
    window.addEventListener('resize', checkOverflow);
    return () => window.removeEventListener('resize', checkOverflow);
  }, [report, analysisViewMode, summaryExpanded]);
  const [severityFilter, setSeverityFilter] = useState<'all' | ClauseSeverity>(
    'all'
  );
  const [clauseDecisions, setClauseDecisions] = useState<
    Record<string, ClauseRedlineDecision>
  >({});
  const [negotiatingClause, setNegotiatingClause] = useState<RiskClause | null>(
    null
  );
  const [restoreVaultForExport, setRestoreVaultForExport] = useState(false);
  const [privateProfile, setPrivateProfile] = useState<PrivateProfile>(() =>
    loadPrivateProfile()
  );
  const [isProfileUnlocked, setIsProfileUnlocked] = useState(false);

  useEffect(() => {
    if (!diagnosticsOpen) {
      setIsProfileUnlocked(false);
      setProfilePinInput('');
      setProfileLockError(null);
    }
  }, [diagnosticsOpen]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        setIsProfileUnlocked(false);
        setProfilePinInput('');
        setProfileLockError(null);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);
  const [profileLockConfigured, setProfileLockConfigured] = useState(() =>
    hasProfileLock()
  );
  const [profilePinInput, setProfilePinInput] = useState('');
  const [enablePasskeyOnSetup, setEnablePasskeyOnSetup] = useState(true);
  const [profileLockError, setProfileLockError] = useState<string | null>(null);
  const [signModalOpen, setSignModalOpen] = useState(false);
  const signatureDataUrl = privateProfile.signatureDataUrl;
  const [includeSignature, setIncludeSignature] = useState(false);
  const [exportCopied, setExportCopied] = useState(false);

  const updatePrivateProfile = (
    updater: PrivateProfile | ((prev: PrivateProfile) => PrivateProfile)
  ) => {
    setPrivateProfile((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      savePrivateProfile(next);
      return next;
    });
  };

  const handleSignatureChange = (next: string | null) => {
    updatePrivateProfile((prev) => ({
      ...prev,
      signatureDataUrl: next
    }));
  };

  useEffect(() => {
    requestExtensionProfileSync();
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== window || !event.data || typeof event.data !== 'object') {
        return;
      }
      const msg = event.data as {
        type?: string;
        profile?: Partial<PrivateProfile>;
        lock?: ProfileLockState | null;
      };
      if (
        msg.type === 'LEGALEASE_SYNC_PROFILE_RESPONSE' ||
        msg.type === 'LEGALEASE_PROFILE_SYNC_RESPONSE' ||
        msg.type === 'LEGALEASE_PROFILE_DATA'
      ) {
        if (msg.profile) {
          setPrivateProfile((prev) => {
            const merged: PrivateProfile = {
              ...prev,
              ...msg.profile,
              signatureDataUrl:
                msg.profile?.signatureDataUrl ?? prev.signatureDataUrl,
              dateFormat: msg.profile?.dateFormat || prev.dateFormat
            };
            savePrivateProfile(merged, { broadcastToExtension: false });
            return merged;
          });
        }
        if (msg.lock !== undefined) {
          saveProfileLockFromSync(msg.lock);
          setProfileLockConfigured(hasProfileLock());
        }
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  const [sampleMenuOpen, setSampleMenuOpen] = useState(false);
  const [policyMenuOpen, setPolicyMenuOpen] = useState(false);
  const sampleMenuRef = useRef<HTMLDivElement | null>(null);
  const policyMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!sampleMenuOpen && !policyMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        sampleMenuOpen &&
        sampleMenuRef.current &&
        !sampleMenuRef.current.contains(e.target as Node)
      ) {
        setSampleMenuOpen(false);
      }
      if (
        policyMenuOpen &&
        policyMenuRef.current &&
        !policyMenuRef.current.contains(e.target as Node)
      ) {
        setPolicyMenuOpen(false);
      }
    };
    const handleEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSampleMenuOpen(false);
        setPolicyMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [sampleMenuOpen, policyMenuOpen]);

  const [deferredInstallPrompt, setDeferredInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [offlineShellReady, setOfflineShellReady] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    const anyDrawerOpen =
      diagnosticsOpen ||
      historyOpen ||
      privacyDrawerOpen ||
      Boolean(negotiatingClause);
    if (!anyDrawerOpen) return;
    const scrollY = window.scrollY;
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.left = '0';
    document.body.style.right = '0';
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.position = '';
      document.body.style.top = '';
      document.body.style.left = '';
      document.body.style.right = '';
      document.body.style.overflow = '';
      window.scrollTo(0, scrollY);
    };
  }, [diagnosticsOpen, historyOpen, privacyDrawerOpen, negotiatingClause]);

  useEffect(() => {
    if (reviewStep === 'final') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [reviewStep]);
  const [historyRecords, setHistoryRecords] = useState<ScanHistoryRecord[]>([]);

  const abortControllerRef = useRef<AbortController | null>(null);

  const effectiveCustomTerms = useMemo(
    () => parseCustomTermsInput(customTermChips, customTermDraft),
    [customTermChips, customTermDraft]
  );

  const [debouncedDocText, setDebouncedDocText] = useState(documentText);
  useEffect(() => {
    if (documentText.length <= 20_000) {
      setDebouncedDocText(documentText);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedDocText(documentText);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [documentText]);

  const liveRedaction = useMemo(
    () => redactDocument(debouncedDocText, { customTerms: effectiveCustomTerms }),
    [debouncedDocText, effectiveCustomTerms]
  );

  const reportCustomTermsKey = useMemo(
    () => (report ? effectiveCustomTerms.join('\u0000') : ''),
    [report, effectiveCustomTerms]
  );
  const [lastReportTermsKey, setLastReportTermsKey] = useState('');
  useEffect(() => {
    if (report) {
      setLastReportTermsKey(effectiveCustomTerms.join('\u0000'));
    }
    // Only capture the custom terms active when the report object changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report]);

  const displayRedaction =
    report &&
    report.redaction.originalText === documentText &&
    reportCustomTermsKey === lastReportTermsKey
      ? report.redaction
      : liveRedaction;

  const estimatedDocTokens = useMemo(
    () => estimateTokenCount(displayRedaction.redactedText),
    [displayRedaction.redactedText]
  );

  const modelFactory: ModelFactory | undefined = useMemo(
    () =>
      firebaseHandle
        ? (mode, schemaKey) => firebaseHandle.getHybridModel(mode, schemaKey)
        : undefined,
    [firebaseHandle]
  );

  useEffect(() => {
    if (!firebaseHandle) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(() => {
        warmUpModelCache(firebaseHandle);
      }, { timeout: 2000 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(() => {
      warmUpModelCache(firebaseHandle);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [firebaseHandle]);

  useEffect(() => {
    let active = true;

    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredInstallPrompt(event as BeforeInstallPromptEvent);
    };
    const handleAppInstalled = () => {
      setDeferredInstallPrompt(null);
    };
    const handleSwControllerChange = () => {
      if (active && navigator.serviceWorker?.controller) {
        setOfflineShellReady(true);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    if ('serviceWorker' in navigator) {
      if (navigator.serviceWorker.controller) {
        setOfflineShellReady(true);
      }
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        handleSwControllerChange
      );
      void navigator.serviceWorker.ready
        .then((registration) => {
          if (active && registration.active) {
            setOfflineShellReady(true);
          }
        })
        .catch(() => {
          // Ignore service worker readiness check errors in restricted contexts.
        });
    }

    void listScanRecords().then((records) => {
      if (active) setHistoryRecords(records);
    });

    void probeChromeNanoAvailability().then((status) => {
      if (active) setChromeAvailability(status);
    });

    void initializeFirebaseServices().then((handle) => {
      if (!active) return;
      if (handle) {
        setFirebaseHandle(handle);
        setRuntimeStatus(handle.status);
        void handle.refreshAppCheckStatus().then((updated) => {
          if (active) {
            setRuntimeStatus((prev) => ({
              ...prev,
              appCheck: updated
            }));
          }
        });
      } else {
        setRuntimeStatus(getUnconfiguredRuntimeStatus());
        setUseSimulatedSandbox(true);
      }
    });

    return () => {
      active = false;
      abortControllerRef.current?.abort();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        'beforeinstallprompt',
        handleBeforeInstallPrompt
      );
      window.removeEventListener('appinstalled', handleAppInstalled);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener(
          'controllerchange',
          handleSwControllerChange
        );
      }
    };
  }, []);

  const commitDraftTerms = (raw: string) => {
    const incoming = raw
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    if (incoming.length === 0) return;
    setCustomTermChips((prev) => Array.from(new Set([...prev, ...incoming])));
    setCustomTermDraft('');
  };

  const handleCustomTermKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commitDraftTerms(customTermDraft);
    }
  };

  const handleSampleSelect = (id: string) => {
    const sample = SAMPLE_DOCUMENTS.find((d) => d.id === id);
    if (!sample) return;
    setSelectedSampleId(sample.id);
    setDocumentText(sample.content);
    setIngestedMeta(null);
    setIngestedSource(null);
    setReport(null);
    setSeverityFilter('all');
    setClauseDecisions({});
    setNegotiatingClause(null);
    setErrorMessage(null);
    setCancelNotice(null);
  };

  const processFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setIsIngestingFile(true);
    setErrorMessage(null);
    setCancelNotice(null);

    try {
      for (const file of files) {
        const { ingestUploadedFile } = await import('./lib/documentIngestor');
        const result = await ingestUploadedFile(file);
        if (result.kind === 'image' && result.attachment) {
          setInlineAttachments((prev) => [...prev, result.attachment!]);
        } else if (typeof result.text === 'string') {
          setSelectedSampleId('custom');
          setDocumentText(result.text);
          setIngestedMeta(result.meta);
          setIngestedSource({
            filename: result.meta.fileName,
            extension: result.meta.extension,
            originalBuffer: result.originalBuffer
          });
          setReport(null);
          setClauseDecisions({});
          setNegotiatingClause(null);
        }
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to ingest uploaded file.'
      );
    } finally {
      setIsIngestingFile(false);
    }
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) {
      await processFiles(event.target.files);
      event.target.value = '';
    }
  };

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDraggingFile(false);
    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      await processFiles(event.dataTransfer.files);
    }
  };

  const removeAttachment = (idx: number) => {
    setInlineAttachments((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleWarmUpNano = async () => {
    if (!firebaseHandle) return;
    setErrorMessage(null);
    setDownloadProgress(0);
    try {
      const model = firebaseHandle.getHybridModel('prefer_on_device');
      await model.initializeDeviceModel((progress) => {
        setDownloadProgress(progress);
      });
      const updated = await probeChromeNanoAvailability();
      setChromeAvailability(updated);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? `Failed to initialize on-device Local Browser AI: ${err.message}`
          : 'Failed to initialize on-device Local Browser AI.'
      );
    } finally {
      setDownloadProgress(null);
    }
  };

  const handleReprobeNano = async () => {
    setIsReprobingNano(true);
    try {
      const updated = await probeChromeNanoAvailability();
      setChromeAvailability(updated);
    } finally {
      setIsReprobingNano(false);
    }
  };

  const handleRefreshAppCheck = async () => {
    if (!firebaseHandle) return;
    const updatedAppCheck = await firebaseHandle.refreshAppCheckStatus();
    setRuntimeStatus((prev) => ({
      ...prev,
      appCheck: updatedAppCheck
    }));
  };

  const handleCancelRun = () => {
    abortControllerRef.current?.abort();
  };

  const reportCacheRef = useRef(new Map<string, HybridExecutionReport>());

  const simpleHash = (input: string): string => {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  };

  const runAnalysis = async (
    forceSandboxOverride?: boolean,
    bypassCache = false
  ) => {
    if (!documentText.trim() && inlineAttachments.length === 0) {
      setErrorMessage(
        'Paste or upload a contract, policy, PDF, DOCX, or scanned image first.'
      );
      return;
    }
    const effectiveSandbox =
      typeof forceSandboxOverride === 'boolean'
        ? forceSandboxOverride
        : !firebaseHandle || useSimulatedSandbox;

    const reportCacheKey = `${policyMode}:${simpleHash(documentText)}`;
    if (!bypassCache && inlineAttachments.length === 0 && !effectiveSandbox) {
      const cachedReport = reportCacheRef.current.get(reportCacheKey);
      if (cachedReport) {
        setErrorMessage(null);
        setCancelNotice(null);
        setReport(cachedReport);
        setAnalysisViewMode(cachedReport.escalation ? 'merged' : 'triage');
        setSeverityFilter('all');
        setClauseDecisions({});
        setNegotiatingClause(null);
        return;
      }
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsAnalyzing(true);
    setActiveStage('pii_redaction');
    setStreamPreview('');
    setErrorMessage(null);
    setCancelNotice(null);

    try {
      const executionReport = await runHybridDocumentAnalysis(documentText, {
        policyMode,
        runCloudEscalation,
        isOnline,
        chromeNanoAvailability: chromeAvailability,
        useSimulatedSandbox: effectiveSandbox,
        cloudModelName: runtimeStatus.cloudModel,
        modelFactory,
        customTerms: effectiveCustomTerms,
        enableSemanticPii,
        inlineAttachments:
          inlineAttachments.length > 0 ? inlineAttachments : undefined,
        bypassCache,
        signal: controller.signal,
        onStageChange: (stage) => {
          setActiveStage(stage);
          if (stage === 'escalation') {
            setStreamPreview('');
          }
        },
        onStreamChunk: (chunkText) => {
          setStreamPreview((prev) => prev + chunkText);
        }
      });
      if (inlineAttachments.length === 0 && !effectiveSandbox) {
        reportCacheRef.current.set(reportCacheKey, executionReport);
      }
      setReport(executionReport);
      setAnalysisViewMode(executionReport.escalation ? 'merged' : 'triage');
      setSeverityFilter('all');
      setClauseDecisions({});
      setNegotiatingClause(null);

      if (documentText.trim().length > 0) {
        const sampleMatch = SAMPLE_DOCUMENTS.find(
          (doc) => doc.id === selectedSampleId
        );
        const derivedTitle =
          ingestedMeta?.fileName ??
          sampleMatch?.label ??
          executionReport.redaction.redactedText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0)
            ?.slice(0, 80) ??
          'Redacted Document Brief';
        const record = buildScanHistoryRecord(derivedTitle, executionReport);
        void saveScanRecord(record)
          .then(() => listScanRecords())
          .then((updated) => setHistoryRecords(updated))
          .catch(() => {
            // Local history persistence is best-effort.
          });
      }
      if (executionReport.escalationBlockedReason) {
        setErrorMessage(
          `Cloud AI Stage 2 unavailable: ${executionReport.escalationBlockedReason}`
        );
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        setErrorMessage('Hybrid analysis cancelled by user.');
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : 'Hybrid document analysis failed.'
        );
      }
    } finally {
      setIsAnalyzing(false);
      setActiveStage(null);
      abortControllerRef.current = null;
    }
  };

  const handleEnableSandboxAndRerun = () => {
    setUseSimulatedSandbox(true);
    void runAnalysis(true);
  };

  const activeAnalysis: DocumentAnalysisResult | null = useMemo(() => {
    if (!report) return null;
    const raw =
      analysisViewMode === 'triage'
        ? report.triage
        : report.escalation ?? report.triage;
    const seenIds = new Set<string>();
    const seenTitleExcerpts = new Set<string>();
    const dedupedClauses = raw.clauses.filter((clause) => {
      const id = clause.id?.trim();
      const titleExcerpt = `${clause.title.trim().toLowerCase()}::${clause.excerpt.trim().toLowerCase()}`;
      if (id && seenIds.has(id)) return false;
      if (seenTitleExcerpts.has(titleExcerpt)) return false;
      if (id) seenIds.add(id);
      seenTitleExcerpts.add(titleExcerpt);
      return true;
    });
    return {
      ...raw,
      clauses: dedupedClauses
    };
  }, [report, analysisViewMode]);

  const clauseDeltaMap = useMemo(() => {
    if (!report || analysisViewMode === 'triage') return {};
    return buildClauseDeltaMap(report.triage, report.escalation);
  }, [report, analysisViewMode]);

  const severityCounts = useMemo(() => {
    const counts: Record<ClauseSeverity, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0
    };
    if (!activeAnalysis) return counts;
    for (const clause of activeAnalysis.clauses) {
      counts[clause.severity] = (counts[clause.severity] ?? 0) + 1;
    }
    return counts;
  }, [activeAnalysis]);

  const filteredClauses = useMemo(() => {
    if (!activeAnalysis) return [];
    const seenIds = new Set<string>();
    const seenTitleExcerpts = new Set<string>();
    const deduped = activeAnalysis.clauses.filter((clause) => {
      const id = clause.id?.trim();
      const titleExcerpt = `${clause.title.trim().toLowerCase()}::${clause.excerpt.trim().toLowerCase()}`;
      if (id && seenIds.has(id)) return false;
      if (seenTitleExcerpts.has(titleExcerpt)) return false;
      if (id) seenIds.add(id);
      seenTitleExcerpts.add(titleExcerpt);
      return true;
    });
    if (severityFilter === 'all') return deduped;
    return deduped.filter((clause) => clause.severity === severityFilter);
  }, [activeAnalysis, severityFilter]);

  const scrollAnchorRef = useRef<{ id: string; top: number } | null>(null);

  const captureClauseAnchor = (clauseId: string) => {
    const el = document.getElementById(`clause-card-${clauseId}`);
    if (!el) return;
    scrollAnchorRef.current = {
      id: clauseId,
      top: el.getBoundingClientRect().top,
    };
  };

  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = document.getElementById(`clause-card-${anchor.id}`);
    if (!el) return;
    const delta = el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) < 0.5) return;

    let parent: HTMLElement | null = el.parentElement;
    while (parent) {
      const style = window.getComputedStyle(parent);
      const overflowY = style.overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        parent.scrollHeight > parent.clientHeight
      ) {
        parent.scrollTop += delta;
        return;
      }
      parent = parent.parentElement;
    }
    window.scrollBy(0, delta);
  }, [expandedClauseId, clauseDecisions]);

  const handleClauseDecisionChange = (
    clauseId: string,
    next: ClauseRedlineDecision
  ) => {
    captureClauseAnchor(clauseId);
    if (next.status !== 'pending') {
      setExpandedClauseId((curr) => (curr === clauseId ? null : curr));
    }
    setClauseDecisions((prev) => {
      const updated = {
        ...prev,
        [clauseId]: next
      };
      if (
        activeAnalysis &&
        activeAnalysis.clauses.length > 0 &&
        activeAnalysis.clauses.every((c) => {
          const s = updated[c.id]?.status;
          return s === 'accepted' || s === 'rejected';
        })
      ) {
        setReviewStep('final');
      }
      return updated;
    });
  };

  const handleAcceptAll = () => {
    if (!activeAnalysis) return;
    setExpandedClauseId(null);
    setClauseDecisions((prev) => {
      const updated = { ...prev };
      for (const clause of activeAnalysis.clauses) {
        const current = updated[clause.id];
        if (!current || current.status === 'pending') {
          updated[clause.id] = {
            ...current,
            status: 'accepted',
          };
        }
      }
      return updated;
    });
    setReviewStep('final');
  };

  const handleApplyNegotiationSuggestion = (
    clauseId: string,
    suggestedRedline: string
  ) => {
    setClauseDecisions((prev) => ({
      ...prev,
      [clauseId]: {
        status: 'accepted',
        customRedline: suggestedRedline
      }
    }));
  };

  const handleCopyMarkdown = async () => {
    if (!report || !activeAnalysis) return;
    const md = formatBriefMarkdown(
      report,
      activeAnalysis,
      clauseDecisions,
      restoreVaultForExport
    );
    try {
      await navigator.clipboard.writeText(md);
      setExportCopied(true);
      setTimeout(() => setExportCopied(false), 1800);
    } catch {
      setErrorMessage(
        'Clipboard access was blocked by the browser. Use {exportDownloaded ? "Downloaded .md" : "Download .md"} instead.'
      );
    }
  };

  const handleExportEditedDocument = async () => {
    if (!report || !activeAnalysis) return;
    const compiled = compileRedlinedDocument(
      report.redaction.redactedText,
      activeAnalysis.clauses,
      clauseDecisions
    );
    const compiledText = restoreVaultForExport
      ? restoreFromVault(compiled.compiledText, report.redaction.vault)
      : compiled.compiledText;

    const replacements = activeAnalysis.clauses
      .filter((clause) => clauseDecisions[clause.id]?.status === 'accepted')
      .map((clause) => {
        const proposal =
          clauseDecisions[clause.id]?.customRedline?.trim() ||
          clause.redlineProposal;
        return {
          original: restoreVaultForExport
            ? restoreFromVault(clause.excerpt, report.redaction.vault)
            : clause.excerpt,
          replacement: restoreVaultForExport
            ? restoreFromVault(proposal, report.redaction.vault)
            : proposal
        };
      })
      .filter((item) => Boolean(item.original && item.replacement));

    const { exportEditedDocument } = await import('./lib/documentExporter');
    const { blob, filename } = await exportEditedDocument({
      originalFilename: ingestedSource?.filename,
      originalBuffer: ingestedSource?.originalBuffer,
      compiledText,
      replacements,
      signatureDataUrl:
        includeSignature && signatureDataUrl ? signatureDataUrl : undefined
    });

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handlePrintPdf = () => {
    window.print();
  };
  void handlePrintPdf;

  const handleInstallPwa = async () => {
    if (!deferredInstallPrompt) return;
    try {
      await deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
    } finally {
      setDeferredInstallPrompt(null);
    }
  };

  const handleLoadHistoryRecord = (record: ScanHistoryRecord) => {
    const restoredReport = reconstructReportFromHistory(record);
    setSelectedSampleId('custom');
    setIngestedMeta(null);
    setIngestedSource(null);
    setDocumentText(record.redactedText);
    setReport(restoredReport);
    setAnalysisViewMode('triage');
    setSeverityFilter('all');
    setClauseDecisions({});
    setNegotiatingClause(null);
    setRestoreVaultForExport(false);
    setErrorMessage(null);
    setCancelNotice(null);
    setHistoryOpen(false);
  };

  const handleDeleteHistoryRecord = async (id: string) => {
    await deleteScanRecord(id);
    const updated = await listScanRecords();
    setHistoryRecords(updated);
  };

  const handleClearHistory = async () => {
    await clearScanHistory();
    setHistoryRecords([]);
  };

  const handleNewDocument = () => {
    setReport(null);
    setDocumentText('');
    setInlineAttachments([]);
    setIngestedSource(null);
    setIngestedMeta(null);
    setActiveStage(null);
    setStreamPreview('');
    setErrorMessage(null);
    setCancelNotice(null);
    setNegotiatingClause(null);
    setReviewStep('issues');
    setPrivacyDrawerOpen(false);
    setSignModalOpen(false);
  };

  const statusLabel =
    chromeAvailability === "available"
      ? "On-Device AI Ready"
      : useSimulatedSandbox || !runtimeStatus.configured
        ? "Local Privacy Active"
        : "Cloud Ready";

  const statusDotClass =
    chromeAvailability === "available"
      ? ""
      : isOnline
        ? ""
        : "amber";

  const hasUserDocument = Boolean(
    ingestedMeta ||
      ingestedSource ||
      selectedSampleId === 'custom' ||
      documentText !== SAMPLE_DOCUMENTS[0].content
  );

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <img
              src="/icons/legalease-logo.jpg"
              alt="LegalEase"
              className="brand-logo-img"
            />
          </div>
          <h1 className="brand-title">LegalEase</h1>
        </div>

        <nav className="workspace-switcher" aria-label="Workspace Mode">
          <button
            type="button"
            className={`workspace-switch-btn ${workspaceMode === 'review' ? 'is-active' : ''}`}
            aria-pressed={workspaceMode === 'review'}
            onClick={() => setWorkspaceMode('review')}
          >
            Document Review
          </button>
          <button
            type="button"
            className={`workspace-switch-btn ${workspaceMode === 'agentic' ? 'is-active' : ''}`}
            aria-pressed={workspaceMode === 'agentic'}
            onClick={() => setWorkspaceMode('agentic')}
          >
            <span className="workspace-switch-dot" aria-hidden="true" />
            <span>Agentic Web</span>
          </button>
        </nav>

        <div className="top-actions">
          <button
            type="button"
            className="status-pill"
            onClick={() => setDiagnosticsOpen((prev) => !prev)}
            aria-expanded={diagnosticsOpen}
            title={offlineShellReady ? "Offline-ready app shell cached locally" : undefined}
          >
            <span className={`status-dot ${statusDotClass}`} />
            <span>{statusLabel}{!isOnline ? " · Offline" : ""}</span>
          </button>

          <button
            type="button"
            className="btn"
            onClick={() => setHistoryOpen(true)}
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
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
              <path d="M3 3v5h5" />
              <path d="M12 7v5l3 2" />
            </svg>
            <span>History{historyRecords.length > 0 ? ` (${historyRecords.length})` : ""}</span>
          </button>

          {deferredInstallPrompt && (
            <button
              type="button"
              className="btn"
              onClick={() => void handleInstallPwa()}
            >
              Install
            </button>
          )}

        </div>
      </header>

      {diagnosticsOpen && (
        <div
          className="drawer-backdrop no-print"
          role="dialog"
          aria-modal="true"
          aria-label="System and AI Diagnostics"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDiagnosticsOpen(false);
          }}
        >
          <aside className="drawer-panel history-drawer-panel">
            <div className="drawer-header">
              <div>
                <span className="telemetry-label">
                  Hybrid Runtime &amp; Routing
                </span>
                <h3>System &amp; AI Diagnostics</h3>
              </div>
              <button
                type="button"
                className="btn-inline"
                onClick={() => setDiagnosticsOpen(false)}
                aria-label="Close diagnostics drawer"
              >
                Close
              </button>
            </div>

            <TelemetryBar
              chromeAvailability={chromeAvailability}
              downloadProgress={downloadProgress}
              isReprobingNano={isReprobingNano}
              isOnline={isOnline}
              firebaseConfigured={runtimeStatus.configured}
              useSimulatedSandbox={useSimulatedSandbox}
              appCheck={runtimeStatus.appCheck}
              triageTelemetry={report?.triageTelemetry ?? null}
              escalationTelemetry={report?.escalationTelemetry ?? null}
              semanticPii={report?.semanticPii}
              cloudDegradation={report?.cloudDegradation}
              onWarmUpNano={handleWarmUpNano}
              onReprobeNano={() => void handleReprobeNano()}
              onRefreshAppCheck={handleRefreshAppCheck}
              onEnableSandbox={handleEnableSandboxAndRerun}
            />

            <div
              className="telemetry-row"
              style={{
                marginTop: '14px',
                paddingTop: '14px',
                borderTop: '1px solid var(--border)'
              }}
            >
              <div className="sample-dropdown" ref={policyMenuRef}>
                <button
                  type="button"
                  className="sample-dropdown-trigger"
                  aria-haspopup="listbox"
                  aria-expanded={policyMenuOpen}
                  aria-label="Routing Policy"
                  onClick={() => setPolicyMenuOpen((prev) => !prev)}
                >
                  <span>
                    Policy:{' '}
                    {policyMode === 'prefer_on_device'
                      ? 'Prefer On-Device'
                      : policyMode === 'only_on_device'
                        ? 'Only On-Device'
                        : policyMode === 'prefer_in_cloud'
                          ? 'Prefer Cloud'
                          : 'Only Cloud'}
                  </span>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 20 20"
                    fill="none"
                    aria-hidden="true"
                    className={`sample-chevron ${policyMenuOpen ? 'open' : ''}`}
                  >
                    <path
                      d="M5 7.5L10 12.5L15 7.5"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>

                {policyMenuOpen && (
                  <div
                    className="sample-menu"
                    role="listbox"
                    aria-label="Routing Policy Options"
                  >
                    {(
                      [
                        { value: 'prefer_on_device', label: 'Prefer On-Device' },
                        { value: 'only_on_device', label: 'Only On-Device' },
                        { value: 'prefer_in_cloud', label: 'Prefer Cloud' },
                        { value: 'only_in_cloud', label: 'Only Cloud' }
                      ] as const
                    ).map((opt) => {
                      const isSelected = opt.value === policyMode;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`sample-menu-item ${isSelected ? 'active' : ''}`}
                          onClick={() => {
                            setPolicyMode(opt.value);
                            setPolicyMenuOpen(false);
                          }}
                        >
                          <span>{opt.label}</span>
                          {isSelected && (
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 20 20"
                              fill="none"
                              aria-hidden="true"
                            >
                              <path
                                d="M4.5 10.5L8.2 14.2L15.5 6.5"
                                stroke="#0B4F3A"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

            <label className="telemetry-pill" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={runCloudEscalation}
                onChange={(e) => setRunCloudEscalation(e.target.checked)}
              />
              <span>Cloud Escalation</span>
            </label>

            <label className="telemetry-pill" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={enableSemanticPii}
                onChange={(e) => setEnableSemanticPii(e.target.checked)}
              />
              <span>Stage 0.5 Semantic PII</span>
            </label>

            <label className="telemetry-pill" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={useSimulatedSandbox}
                onChange={(e) => setUseSimulatedSandbox(e.target.checked)}
              />
              <span>Sandbox Mode</span>
            </label>
          </div>

          <div
            style={{
              marginTop: '1.25rem',
              paddingTop: '1rem',
              borderTop: '1px solid var(--border-subtle, #334155)'
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '0.5rem'
              }}
            >
              <div className="telemetry-label" style={{ marginBottom: 0 }}>
                Private Profile &amp; Signing
              </div>
              {isProfileUnlocked && (
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ fontSize: '0.75rem', padding: '0.25rem 0.6rem' }}
                  onClick={() => {
                    setIsProfileUnlocked(false);
                    setProfilePinInput('');
                    setProfileLockError(null);
                  }}
                >
                  Lock Profile
                </button>
              )}
            </div>

            {!isProfileUnlocked ? (
              <div
                style={{
                  background: 'var(--bg-paper)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '0.85rem',
                  color: 'var(--ink)'
                }}
              >
                <p style={{ margin: '0 0 0.6rem 0', fontSize: '0.82rem', color: 'var(--ink-muted)' }}>
                  {profileLockConfigured
                    ? 'Private Profile is locked. Enter your PIN/Password or use your device passkey to view or edit.'
                    : 'Set a PIN or Password (and optional Passkey) to protect your Private Profile.'}
                </p>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    type="password"
                    className="input"
                    placeholder={profileLockConfigured ? 'Enter PIN / Password' : 'Create PIN / Password (min 4 chars)'}
                    value={profilePinInput}
                    onChange={(e) => {
                      setProfilePinInput(e.target.value);
                      setProfileLockError(null);
                    }}
                    style={{
                      flex: '1 1 180px'
                    }}
                  />
                  {profileLockConfigured ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={async () => {
                          const ok = await verifyProfilePin(profilePinInput);
                          if (ok) {
                            setIsProfileUnlocked(true);
                            setProfilePinInput('');
                            setProfileLockError(null);
                          } else {
                            setProfileLockError('Incorrect PIN or Password.');
                          }
                        }}
                      >
                        Unlock with PIN
                      </button>
                      {loadProfileLock()?.credentialId && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={async () => {
                            const ok = await verifyProfilePasskey();
                            if (ok) {
                              setIsProfileUnlocked(true);
                              setProfilePinInput('');
                              setProfileLockError(null);
                            } else {
                              setProfileLockError('Passkey verification cancelled or failed.');
                            }
                          }}
                        >
                          Unlock with Passkey
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={async () => {
                        const res = await setupProfileLock(
                          profilePinInput,
                          enablePasskeyOnSetup
                        );
                        if (res.ok) {
                          setProfileLockConfigured(true);
                          setIsProfileUnlocked(true);
                          setProfilePinInput('');
                          setProfileLockError(null);
                        } else {
                          setProfileLockError(res.error || 'Failed to set lock.');
                        }
                      }}
                    >
                      Set Lock &amp; Unlock
                    </button>
                  )}
                </div>
                {!profileLockConfigured && (
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.4rem',
                      marginTop: '0.55rem',
                      fontSize: '0.78rem',
                      color: 'var(--ink-muted)',
                      cursor: 'pointer'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={enablePasskeyOnSetup}
                      onChange={(e) => setEnablePasskeyOnSetup(e.target.checked)}
                    />
                    Also enable Device Passkey / Biometrics
                  </label>
                )}
                {profileLockError && (
                  <div style={{ marginTop: '0.45rem', fontSize: '0.78rem', color: 'var(--accent-crimson)' }}>
                    {profileLockError}
                  </div>
                )}
              </div>
            ) : (
              <>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: '0.5rem',
                marginBottom: '0.6rem'
              }}
            >
              <input
                type="text"
                className="input"
                placeholder="Full Name"
                value={privateProfile.fullName}
                onChange={(e) =>
                  updatePrivateProfile((prev) => ({
                    ...prev,
                    fullName: e.target.value
                  }))
                }
              />
              <input
                type="email"
                className="input"
                placeholder="Email"
                value={privateProfile.email}
                onChange={(e) =>
                  updatePrivateProfile((prev) => ({
                    ...prev,
                    email: e.target.value
                  }))
                }
              />
              <input
                type="tel"
                className="input"
                placeholder="Phone"
                value={privateProfile.phone}
                onChange={(e) =>
                  updatePrivateProfile((prev) => ({
                    ...prev,
                    phone: e.target.value
                  }))
                }
              />
              <input
                type="text"
                className="input"
                placeholder="Company"
                value={privateProfile.company}
                onChange={(e) =>
                  updatePrivateProfile((prev) => ({
                    ...prev,
                    company: e.target.value
                  }))
                }
              />
              <input
                type="text"
                className="input"
                placeholder="Title"
                value={privateProfile.title}
                onChange={(e) =>
                  updatePrivateProfile((prev) => ({
                    ...prev,
                    title: e.target.value
                  }))
                }
              />
              <input
                type="text"
                className="input"
                placeholder="Address"
                value={privateProfile.address}
                onChange={(e) =>
                  updatePrivateProfile((prev) => ({
                    ...prev,
                    address: e.target.value
                  }))
                }
              />
            </div>

            <div style={{ marginBottom: '0.65rem' }}>
              <label
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.25rem',
                  fontSize: '0.82rem'
                }}
              >
                <span>Preferred Date Format</span>
                <select
                  className="le-select"
                  value={privateProfile.dateFormat}
                  onChange={(e) =>
                    updatePrivateProfile((prev) => ({
                      ...prev,
                      dateFormat: e.target.value as DateFormatOption
                    }))
                  }
                >
                  {DATE_FORMAT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.6rem',
                flexWrap: 'wrap'
              }}
            >
              <label className="btn-secondary" style={{ cursor: 'pointer' }}>
                Upload Signature (Auto-Transparent)
                <input
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    void extractTransparentSignature(file)
                      .then((png) => handleSignatureChange(png))
                      .catch((err) =>
                        setErrorMessage(
                          err instanceof Error
                            ? err.message
                            : 'Failed to process signature.'
                        )
                      );
                    e.target.value = '';
                  }}
                />
              </label>
              {privateProfile.signatureDataUrl && (
                <>
                  <img
                    src={privateProfile.signatureDataUrl}
                    alt="Saved signature preview"
                    style={{
                      height: '34px',
                      background: '#fff',
                      padding: '2px 6px',
                      borderRadius: '4px'
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => handleSignatureChange(null)}
                  >
                    Clear
                  </button>
                </>
              )}
            </div>
              </>
            )}
          </div>
          </aside>
        </div>
      )}

      {signModalOpen &&
        ingestedSource?.extension === 'pdf' &&
        ingestedSource.originalBuffer && (
          <PdfSignModal
            open={signModalOpen}
            onClose={() => setSignModalOpen(false)}
            pdfBytes={ingestedSource.originalBuffer}
            filename={ingestedSource.filename}
            profile={privateProfile}
            policyMode={policyMode}
            onUpdateSignature={(sig) => handleSignatureChange(sig)}
          />
        )}

      <main className="single-canvas">
        <div hidden={workspaceMode !== 'agentic'}>
          <AgenticWebPanel
            activeDocumentText={documentText}
            hasUserDocument={hasUserDocument}
            modelFactory={modelFactory}
          />
        </div>
        <div hidden={workspaceMode !== 'review'}>
        {!activeAnalysis && !report && !isAnalyzing ? (
          <section className="intake-canvas no-print" aria-label="Document Intake">
            <div className="intake-hero">
              <h2 className="intake-headline">Review any contract, privately.</h2>
              <p className="intake-subtitle">
                Personal details are masked locally in your browser before any AI analysis runs.
              </p>
            </div>

            <div className="doc-sheet">
              <div className="doc-sheet-header">
                <div className="sample-dropdown" ref={sampleMenuRef}>
                  <button
                    type="button"
                    className="sample-dropdown-trigger"
                    aria-haspopup="listbox"
                    aria-expanded={sampleMenuOpen}
                    aria-label="Sample Contract"
                    onClick={() => setSampleMenuOpen((prev) => !prev)}
                  >
                    <span>
                      {selectedSampleId === 'custom'
                        ? 'Custom Document'
                        : selectedSampleId === SAMPLE_DOCUMENTS[0]?.id
                          ? 'Contract Template'
                          : `Contract Template · ${
                              SAMPLE_DOCUMENTS.find((d) => d.id === selectedSampleId)
                                ?.label ?? 'Sample'
                            }`}
                    </span>
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 20 20"
                      fill="none"
                      aria-hidden="true"
                      className={`sample-chevron ${sampleMenuOpen ? 'open' : ''}`}
                    >
                      <path
                        d="M5 7.5L10 12.5L15 7.5"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>

                  {sampleMenuOpen && (
                    <div
                      className="sample-menu"
                      role="listbox"
                      aria-label="Sample Contract Options"
                    >
                      {SAMPLE_DOCUMENTS.map((doc) => {
                        const isSelected = doc.id === selectedSampleId;
                        return (
                          <button
                            key={doc.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={`sample-menu-item ${isSelected ? 'active' : ''}`}
                            onClick={() => {
                              handleSampleSelect(doc.id);
                              setSampleMenuOpen(false);
                            }}
                          >
                            <span>{doc.label}</span>
                            {isSelected && (
                              <svg
                                width="14"
                                height="14"
                                viewBox="0 0 20 20"
                                fill="none"
                                aria-hidden="true"
                              >
                                <path
                                  d="M4.5 10.5L8.2 14.2L15.5 6.5"
                                  stroke="#0B4F3A"
                                  strokeWidth="2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                <span className="doc-privacy-badge">
                  {displayRedaction.totalMasked} personal details hidden locally
                </span>
              </div>

              <div
                className={`dropzone-wrap ${isDraggingFile ? "dragging" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFile(true);
                }}
                onDragLeave={() => setIsDraggingFile(false)}
                onDrop={(e) => void handleDrop(e)}
              >
                <textarea
                  className="doc-textarea"
                  value={documentText}
                  onChange={(e) => {
                    setDocumentText(e.target.value);
                    setSelectedSampleId("custom");
                  }}
                  placeholder="Paste a contract, privacy policy, or vendor DPA here — or drag and drop a PDF, DOCX, or scanned image."
                />

                {inlineAttachments.length > 0 && (
                  <div className="attachment-chips">
                    {inlineAttachments.map((att, idx) => (
                      <span
                        key={`${att.name ?? att.mimeType}-${idx}`}
                        className="attachment-chip"
                      >
                        <span>{att.name ?? att.mimeType}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${att.name ?? "image attachment"}`}
                          onClick={() => removeAttachment(idx)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="doc-sheet-footer">
                <div className="doc-toolbar-left">
                  <label className="btn btn-sm" style={{ cursor: "pointer" }}>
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
                      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                    <span>{isIngestingFile ? "Reading..." : "Upload PDF, DOCX, or Image"}</span>
                    <input
                      type="file"
                      accept=".txt,.md,.pdf,.docx,.png,.jpg,.jpeg,.webp"
                      multiple
                      onChange={(e) => void handleFileUpload(e)}
                      hidden
                    />
                  </label>

                  <input
                    type="text"
                    className="custom-terms-input"
                    value={customTermDraft}
                    onChange={(e) => setCustomTermDraft(e.target.value)}
                    onKeyDown={handleCustomTermKeyDown}
                    placeholder="Protect custom names..."
                  />
                </div>

                <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void runAnalysis()}
                    disabled={!documentText.trim() && inlineAttachments.length === 0}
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
                      <path d="M22 2L11 13" />
                      <path d="M22 2L15 22L11 13L2 9L22 2Z" />
                    </svg>
                    <span>Review Document</span>
                  </button>
                  {ingestedSource?.extension === 'pdf' && ingestedSource.originalBuffer && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setSignModalOpen(true)}
                      style={{
                        position: 'absolute',
                        top: 'calc(100% + 8px)',
                        left: 0,
                        width: '100%',
                        justifyContent: 'center',
                        whiteSpace: 'nowrap',
                        zIndex: 10
                      }}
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
                </div>
              </div>

              <div className="doc-meta-line">
                <span>
                  {documentText.length.toLocaleString()} chars · ~{estimatedDocTokens} tokens
                  {ingestedMeta ? ` · ${ingestedMeta.fileName}` : ""}
                </span>
              </div>
            </div>

            <p className="trust-footer">
              Personal details stay on your device · Powered by On-Device AI &amp; Cloud Fallback · Works offline
            </p>
          </section>
        ) : (
          <section className="review-canvas" aria-label="Executive Brief">
            {isAnalyzing && activeStage && (
              <div className="progress-banner" role="status">
                <div className="progress-banner-row">
                  <span style={{ display: 'inline-flex', alignItems: 'center', fontWeight: 600 }}>
                    <span className="progress-live-dot" aria-hidden="true" />
                    Reviewing contract...
                  </span>
                  <span className="muted-sm mono tabular" style={{ marginLeft: '10px' }}>
                    {elapsedSeconds}s
                  </span>
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    onClick={handleCancelRun}
                    style={{ marginLeft: 'auto' }}
                  >
                    Cancel
                  </button>
                </div>
                <div className="progress-track" aria-hidden="true">
                  <div className="progress-indeterminate" />
                </div>
              </div>
            )}

            {isAnalyzing && !report && (
              <div className="grammarly-split">
                <div className="grammarly-doc-pane">
                  <div className="grammarly-pane-head">
                    <span>Document</span>
                    <span className="grammarly-pane-meta">
                      {partialClauses.length} highlighted{' '}
                      {partialClauses.length === 1 ? 'issue' : 'issues'}
                    </span>
                  </div>
                  <div className="grammarly-doc-body">
                    {(() => {
                      const sourceText = documentText;
                      const lowerSource = sourceText.toLowerCase();
                      const matches: Array<{
                        start: number;
                        end: number;
                        clause: (typeof partialClauses)[number];
                      }> = [];
                      for (const clause of partialClauses) {
                        const rawExcerpt = clause.excerpt.trim();
                        if (!rawExcerpt) continue;
                        const exactIdx = lowerSource.indexOf(rawExcerpt.toLowerCase());
                        if (exactIdx !== -1) {
                          const matchStart = exactIdx;
                          const matchEnd = exactIdx + rawExcerpt.length;
                          const overlaps = matches.some(
                            (m) => matchStart < m.end && matchEnd > m.start
                          );
                          if (!overlaps) {
                            matches.push({ start: matchStart, end: matchEnd, clause });
                          }
                        }
                      }
                      matches.sort((a, b) => a.start - b.start);
                      const nodes: React.ReactNode[] = [];
                      let cursor = 0;
                      for (const m of matches) {
                        if (m.start > cursor) {
                          nodes.push(sourceText.slice(cursor, m.start));
                        }
                        nodes.push(
                          <mark
                            key={`${m.clause.id}-${m.start}`}
                            className={`doc-highlight sev-${m.clause.severity}`}
                            title={`${m.clause.severity.toUpperCase()}: ${m.clause.title}`}
                          >
                            {sourceText.slice(m.start, m.end)}
                          </mark>
                        );
                        cursor = m.end;
                      }
                      if (cursor < sourceText.length) {
                        nodes.push(sourceText.slice(cursor));
                      }
                      return nodes;
                    })()}
                  </div>
                </div>

                <div className="grammarly-issues-pane">
                  <div className="clause-list">
                    {partialClauses.map((clause) => (
                      <ClauseCard
                        key={clause.id}
                        clause={clause}
                        isExpanded={false}
                        isSelected={false}
                      />
                    ))}
                    <div className="clause-skeleton-card" aria-hidden="true">
                      <div className="clause-skeleton-line" style={{ width: '38%' }} />
                      <div className="clause-skeleton-line" style={{ width: '82%' }} />
                      <div className="clause-skeleton-line" style={{ width: '64%' }} />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeAnalysis && report && (
              <>
                <div className="verdict-card">
                  <div className="verdict-top-row">
                    <div className="risk-headline">
                      <span className="risk-score-num tabular">
                        {activeAnalysis.overallRiskScore} / 100
                      </span>
                      <span
                        className={`risk-posture-pill ${activeAnalysis.riskPosture.toLowerCase()}`}
                      >
                        {activeAnalysis.riskPosture} Risk
                      </span>
                      <button
                        type="button"
                        className="privacy-indicator privacy-indicator-btn"
                        data-tooltip="Inspect personal details hidden locally before AI review"
                        onClick={() => setPrivacyDrawerOpen(true)}
                      >
                        Proof of Privacy ({report.redaction.totalMasked}) ↗
                      </button>
                    </div>

                    <div className="verdict-actions no-print">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void runAnalysis(undefined, true)}
                        disabled={isAnalyzing}
                      >
                        Rerun Review
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={handleNewDocument}
                      >
                        ← New Document
                      </button>
                    </div>
                  </div>
                  <p
                    ref={summaryRef}
                    className={`review-summary-text${summaryExpanded ? '' : ' clamped'}`}
                  >
                    {activeAnalysis.executiveSummary}
                  </p>
                  {activeAnalysis.executiveSummary &&
                    (summaryOverflows || summaryExpanded) && (
                      <button
                        type="button"
                        className="review-summary-toggle"
                        onClick={() => setSummaryExpanded((prev) => !prev)}
                        aria-expanded={summaryExpanded}
                      >
                        {summaryExpanded ? 'Show less ▴' : 'Show more ▾'}
                      </button>
                    )}
                </div>

                {reviewStep === 'issues' && (
                  <div className="review-tab-panel">
                    {report.delta && (
                      <HybridDeltaPanel
                        delta={report.delta}
                        triageTelemetry={report.triageTelemetry}
                        escalationTelemetry={report.escalationTelemetry}
                        hasEscalation={Boolean(report.escalation)}
                        viewMode={analysisViewMode}
                        onViewModeChange={setAnalysisViewMode}
                      />
                    )}

                    <div className="grammarly-split">
                      <div className="grammarly-doc-pane">
                        <div className="grammarly-pane-head">
                          <span>Document</span>
                          {(() => {
                            const pendingCount = activeAnalysis.clauses.filter((c) => {
                              const s = clauseDecisions[c.id]?.status;
                              return s !== 'accepted' && s !== 'rejected';
                            }).length;
                            return (
                              <span className="grammarly-pane-meta">
                                {pendingCount} highlighted{' '}
                                {pendingCount === 1 ? 'issue' : 'issues'}
                              </span>
                            );
                          })()}
                        </div>
                        <div
                          className="grammarly-doc-body"
                          ref={docBodyRef}
                                  onMouseUp={() => {
                                    const sel = window.getSelection();
                                    const rawText = sel?.toString().trim() ?? '';
                                    if (
                                      !sel ||
                                      sel.isCollapsed ||
                                      rawText.length < 20 ||
                                      !docBodyRef.current ||
                                      !sel.anchorNode ||
                                      !docBodyRef.current.contains(sel.anchorNode)
                                    ) {
                                      setSelectionPill(null);
                                      return;
                                    }
                                    const range = sel.getRangeAt(0);
                                    const rect = range.getBoundingClientRect();
                                    setSelectionPill({
                                      text: rawText,
                                      top: Math.max(12, rect.top - 42),
                                      left: Math.min(
                                        window.innerWidth - 180,
                                        Math.max(12, rect.left + rect.width / 2 - 75)
                                      )
                                    });
                                  }}
                                >
                          {(() => {
                            const sourceText = report.redaction.originalText || documentText;
                            const lowerSource = sourceText.toLowerCase();
                            type MatchRange = {
                              start: number;
                              end: number;
                              clause: (typeof activeAnalysis.clauses)[number];
                            };
                            const matches: MatchRange[] = [];
                            for (const clause of activeAnalysis.clauses) {
                              const rawExcerpt = restoreFromVault(
                                clause.excerpt,
                                report.redaction.vault
                              ).trim();
                              if (!rawExcerpt) continue;
                              const segments = rawExcerpt
                                .split(/\.{3}|…/)
                                .map((s) => s.replace(/\s+/g, ' ').trim())
                                .filter((s) => s.length >= 6)
                                .sort((a, b) => b.length - a.length);
                              const candidates =
                                segments.length > 0
                                  ? segments
                                  : [rawExcerpt.replace(/\s+/g, ' ')];

                              let matchStart = -1;
                              let matchEnd = -1;
                              for (const cand of candidates) {
                                const exactIdx = lowerSource.indexOf(cand.toLowerCase());
                                if (exactIdx !== -1) {
                                  matchStart = exactIdx;
                                  matchEnd = exactIdx + cand.length;
                                  break;
                                }
                                const escaped = cand
                                  .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                                  .replace(/\s+/g, '\\s+');
                                const re = new RegExp(escaped, 'i');
                                const m = re.exec(sourceText);
                                if (m && m.index !== undefined) {
                                  matchStart = m.index;
                                  matchEnd = m.index + m[0].length;
                                  break;
                                }
                              }
                              if (matchStart === -1) continue;
                              const overlaps = matches.some(
                                (m) => matchStart < m.end && matchEnd > m.start
                              );
                              if (!overlaps) {
                                matches.push({ start: matchStart, end: matchEnd, clause });
                              }
                            }
                            matches.sort((a, b) => a.start - b.start);
                            const nodes: React.ReactNode[] = [];
                            let cursor = 0;
                            for (const m of matches) {
                              if (m.start > cursor) {
                                nodes.push(sourceText.slice(cursor, m.start));
                              }
                              const isActive = expandedClauseId === m.clause.id;
                              const decisionStatus =
                                clauseDecisions[m.clause.id]?.status;
                              if (
                                decisionStatus === 'accepted' ||
                                decisionStatus === 'rejected'
                              ) {
                                nodes.push(sourceText.slice(m.start, m.end));
                              } else {
                                nodes.push(
                                  <mark
                                    key={`${m.clause.id}-${m.start}`}
                                    data-clause-id={m.clause.id}
                                    className={`doc-highlight sev-${m.clause.severity}${
                                      isActive ? ' is-active' : ''
                                    }`}
                                    title={`${m.clause.severity.toUpperCase()}: ${m.clause.title}`}
                                    onClick={() => {
                                      setExpandedClauseId(m.clause.id);
                                      requestAnimationFrame(() => {
                                        document
                                          .getElementById(`clause-card-${m.clause.id}`)
                                          ?.scrollIntoView({
                                            behavior: 'smooth',
                                            block: 'nearest'
                                          });
                                      });
                                    }}
                                  >
                                    {sourceText.slice(m.start, m.end)}
                                  </mark>
                                );
                              }
                              cursor = m.end;
                            }
                            if (cursor < sourceText.length) {
                              nodes.push(sourceText.slice(cursor));
                            }
                            return nodes;
                          })()}
                        </div>
                        {selectionExplain && (
                          <div className="doc-explain-popover" role="region" aria-label="Selection explanation">
                            <div className="doc-explain-head">
                              <span>Plain-English Explanation</span>
                              <button
                                type="button"
                                className="doc-explain-close"
                                onClick={() => setSelectionExplain(null)}
                                aria-label="Close explanation"
                              >
                                ×
                              </button>
                            </div>
                            <p className="doc-explain-quote">
                              “{selectionExplain.text.slice(0, 140)}
                              {selectionExplain.text.length > 140 ? '…' : ''}”
                            </p>
                            {selectionExplain.loading ? (
                              <p className="doc-explain-status">Explaining selection…</p>
                            ) : selectionExplain.error ? (
                              <p className="doc-explain-error">{selectionExplain.error}</p>
                            ) : (
                              <p className="doc-explain-body">{selectionExplain.explanation}</p>
                            )}
                          </div>
                        )}
                      </div>
                      {selectionPill && (
                        <button
                          type="button"
                          className="doc-explain-pill"
                          style={{ top: selectionPill.top, left: selectionPill.left }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={async () => {
                            const selectedText = selectionPill.text;
                            setSelectionPill(null);
                            setSelectionExplain({
                              text: selectedText,
                              explanation: '',
                              loading: true,
                              error: null
                            });
                            try {
                              const reply = await negotiateClauseTurn({
                                clause: {
                                  id: 'selection-explain',
                                  title: 'Selected Excerpt',
                                  severity: 'medium',
                                  category: 'Selection',
                                  excerpt: selectedText,
                                  rationale: 'User-selected excerpt for plain-English explanation.',
                                  redlineProposal: ''
                                },
                                redactedDocumentContext:
                                  report?.redaction.redactedText || documentText,
                                modelFactory,
                                isOnline,
                                chromeNanoAvailability: chromeAvailability,
                                policyMode,
                                useSimulatedSandbox,
                                userMessage:
                                  'Explain this selected contract excerpt in plain English: what does it mean, what is the practical risk for the signing party, and what should they watch out for? Keep it concise (3-4 sentences).'
                              });
                              setSelectionExplain({
                                text: selectedText,
                                explanation: reply.text,
                                loading: false,
                                error: null
                              });
                            } catch (err) {
                              setSelectionExplain({
                                text: selectedText,
                                explanation: '',
                                loading: false,
                                error:
                                  err instanceof Error
                                    ? err.message
                                    : 'Unable to explain selection.'
                              });
                            }
                          }}
                        >
                          Explain Selection
                        </button>
                      )}

                      <div className="grammarly-issues-pane">
                        {activeAnalysis.clauses.length > 0 && (
                          <div className="filter-row">
                            <div className="filter-pills">
                              <button
                                type="button"
                                className={`filter-pill ${
                                  severityFilter === "all" ? "active" : ""
                                }`}
                                onClick={() => setSeverityFilter("all")}
                              >
                                All ({activeAnalysis.clauses.length})
                              </button>
                              {(
                                [
                                  ["critical", "Critical"],
                                  ["high", "High"],
                                  ["medium", "Medium"],
                                  ["low", "Low"]
                                ] as const
                              )
                                .filter(([sev]) => severityCounts[sev] > 0)
                                .map(([sev, label]) => (
                                <button
                                  key={sev}
                                  type="button"
                                  className={`filter-pill ${
                                    severityFilter === sev ? "active" : ""
                                  }`}
                                  onClick={() =>
                                    setSeverityFilter((prev) =>
                                      prev === sev ? "all" : sev
                                    )
                                  }
                                >
                                  {label} ({severityCounts[sev]})
                                </button>
                              ))}
                            </div>
                            {(() => {
                              const pendingCount = activeAnalysis.clauses.filter(
                                (c) =>
                                  !clauseDecisions[c.id] ||
                                  clauseDecisions[c.id].status === 'pending'
                              ).length;
                              return (
                                pendingCount > 0 && (
                                  <button
                                    type="button"
                                    className="btn-accept-all"
                                    onClick={handleAcceptAll}
                                  >
                                    Accept All ({pendingCount})
                                  </button>
                                )
                              );
                            })()}
                          </div>
                        )}

                        <div className="clause-list">
                          {filteredClauses.length > 0 ? (
                            filteredClauses.map((clause) => (
                              <ClauseCard
                                key={clause.id}
                                clause={clause}
                                decision={clauseDecisions[clause.id]}
                                deltaBadge={clauseDeltaMap[clause.id]}
                                isExpanded={expandedClauseId === clause.id}
                                isSelected={expandedClauseId === clause.id}
                                onToggleExpand={() => {
                                  captureClauseAnchor(clause.id);
                                  setExpandedClauseId((prev) =>
                                    prev === clause.id ? null : clause.id
                                  );
                                }}
                                onDecisionChange={handleClauseDecisionChange}
                                onOpenNegotiate={setNegotiatingClause}
                              />
                            ))
                          ) : (
                            <div style={{ padding: "20px 0", color: "var(--muted)", fontSize: "0.85rem" }}>
                              No {severityFilter} issues found.{" "}
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => setSeverityFilter("all")}
                              >
                                Show all
                              </button>
                            </div>
                          )}
                        </div>

                        <div
                          className="issues-bottom-cta no-print"
                          style={{
                            display: 'flex',
                            justifyContent: 'flex-end',
                            gap: '12px',
                            marginTop: '16px'
                          }}
                        >
                          {ingestedSource?.extension === 'pdf' &&
                            ingestedSource.originalBuffer && (
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => setSignModalOpen(true)}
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
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => setReviewStep('final')}
                          >
                            Review Final Changes (
                            {Object.values(clauseDecisions).filter((d) => d.status === 'accepted').length}) →
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {reviewStep === 'final' && (
                  <div className="review-tab-panel">
                    <div
                      className="step2-back-row no-print"
                      style={{ marginBottom: '12px' }}
                    >
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setReviewStep('issues')}
                      >
                        ← Back to Issues
                      </button>
                    </div>
                    <ContractDiffView
                      redaction={report.redaction}
                      documentFormat={ingestedMeta?.format}
                      originalBuffer={ingestedSource?.originalBuffer}
                      clauses={activeAnalysis.clauses}
                      decisions={clauseDecisions}
                      restoreVaultForView={restoreVaultForExport}
                      onToggleRestoreVault={setRestoreVaultForExport}
                      includeSignature={includeSignature}
                      onToggleIncludeSignature={(next) => {
                        setIncludeSignature(next);
                        if (
                          next &&
                          ingestedSource?.extension === 'pdf' &&
                          ingestedSource.originalBuffer
                        ) {
                          setSignModalOpen(true);
                        }
                      }}
                      signatureDataUrl={signatureDataUrl}
                      onSignatureChange={handleSignatureChange}
                      onExport={() => {
                        void handleExportEditedDocument();
                      }}
                      onCopyMarkdown={() => {
                        void handleCopyMarkdown();
                      }}
                      exportCopied={exportCopied}
                      downloadLabel={
                        ingestedSource
                          ? `Download .${ingestedSource.extension}`
                          : 'Download .md'
                      }
                      canSignPdf={Boolean(
                        ingestedSource?.extension === 'pdf' &&
                          ingestedSource.originalBuffer
                      )}
                      onSignDocument={() => setSignModalOpen(true)}
                    />
                  </div>
                )}
              </>
            )}
          </section>
        )}
        </div>
      </main>

      {privacyDrawerOpen && report && (
        <div
          className="drawer-backdrop"
          role="presentation"
          onClick={() => setPrivacyDrawerOpen(false)}
        >
          <aside
            className="privacy-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Proof of Privacy"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="privacy-drawer-head">
              <div>
                <h3>Proof of Privacy</h3>
                <p className="muted-sm">
                  Before any cloud AI call ran, {report.redaction.totalMasked} personal{' '}
                  {report.redaction.totalMasked === 1 ? 'detail was' : 'details were'} masked
                  locally in your browser. Your original names, emails, and numbers never left
                  this device.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPrivacyDrawerOpen(false)}
                aria-label="Close Proof of Privacy"
              >
                ✕
              </button>
            </div>
            <div className="privacy-drawer-body">
              <RedactionDiff
                redaction={report.redaction}
                documentFormat={ingestedMeta?.format}
                originalBuffer={ingestedSource?.originalBuffer}
              />
            </div>
          </aside>
        </div>
      )}

      <ClauseNegotiationDrawer
        clause={negotiatingClause}
        redactedDocumentContext={displayRedaction.redactedText}
        policyMode={policyMode}
        isOnline={isOnline}
        chromeNanoAvailability={chromeAvailability}
        useSimulatedSandbox={!firebaseHandle || useSimulatedSandbox}
        modelFactory={modelFactory}
        onClose={() => setNegotiatingClause(null)}
        onApplySuggestion={handleApplyNegotiationSuggestion}
      />

      <LocalHistoryDrawer
        isOpen={historyOpen}
        records={historyRecords}
        onClose={() => setHistoryOpen(false)}
        onSelectRecord={handleLoadHistoryRecord}
        onDeleteRecord={(id) => void handleDeleteHistoryRecord(id)}
        onClearAll={() => void handleClearHistory()}
      />

      {errorMessage && (
        <>
          {errorToastCollapsed ? (
            <button
              type="button"
              className="error-mini-badge"
              aria-label="Show error details"
              title="Error — click to view details"
              onClick={() => setErrorModalOpen(true)}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="error-toast"
              role="alert"
              onClick={() => setErrorModalOpen(true)}
            >
              <span className="error-toast-icon" aria-hidden="true">
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
              </span>
              <span className="error-toast-heading">
                {(() => {
                  const firstLine = errorMessage.split(/\r?\n/)[0].trim();
                  const colonIdx = firstLine.indexOf(':');
                  if (colonIdx > 0 && colonIdx <= 48) {
                    return firstLine.slice(0, colonIdx);
                  }
                  return firstLine.length > 52 ? `${firstLine.slice(0, 49)}...` : firstLine;
                })()}
              </span>
            </button>
          )}

          {errorModalOpen && (
            <div
              className="error-modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-labelledby="error-modal-title"
              onClick={() => setErrorModalOpen(false)}
            >
              <div className="error-modal" onClick={(e) => e.stopPropagation()}>
                <div className="error-modal-header">
                  <div className="error-modal-title-row">
                    <span className="error-toast-icon" aria-hidden="true">
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="12" cy="12" r="10" />
                        <line x1="12" y1="8" x2="12" y2="12" />
                        <line x1="12" y1="16" x2="12.01" y2="16" />
                      </svg>
                    </span>
                    <h3 id="error-modal-title" className="error-modal-title">
                      Error Details
                    </h3>
                  </div>
                  <button
                    type="button"
                    className="error-banner-dismiss"
                    aria-label="Close"
                    onClick={() => setErrorModalOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <div className="error-modal-body">
                  <p className="error-modal-message">{errorMessage}</p>
                </div>
                <div className="error-modal-footer">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setErrorModalOpen(false)}
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      setErrorModalOpen(false);
                      setErrorMessage(null);
                    }}
                  >
                    Dismiss Error
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default App;
