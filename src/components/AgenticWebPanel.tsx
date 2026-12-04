import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ActionConfirmationItem, SiteActionDefinition } from '../agentic/actions';
import {
  PROVIDER_PRESETS,
  clearAllByokProfiles,
  loadTabByokSetup,
  saveTabByokSetup,
  upsertByokProfile,
  type ActiveRouterSelection
} from '../agentic/byok';
import {
  OpenAgenticEngine,
  type ConsentDecision,
  type ConsentRequest,
  type TraceEvent
} from '../agentic/engine';
import {
  COMPLIANCE_BRIEF_STORAGE_KEY,
  createLegalEaseSiteActions,
  readComplianceBriefs,
  type ComplianceBriefRecord
} from '../agentic/legalActions';
import { renderMarkdownToHtml } from '../agentic/markdown';
import type { ModelFactory } from '../lib/hybridRouter';

declare global {
  interface Window {
    __LEGALEASE_AGENTIC_BRIDGE__?: {
      engine: OpenAgenticEngine;
      actions: OpenAgenticEngine['actions'];
      siteActions: SiteActionDefinition[];
    };
    __LEGALEASE_SITE_ACTIONS__?: SiteActionDefinition[];
    LegalEaseAgentRuntime?: {
      attachEngine?: (engine: OpenAgenticEngine | null, actions: SiteActionDefinition[] | null) => boolean;
      invoke?: (actionName: string, payload?: Record<string, unknown>, options?: { requestId?: string }) => Promise<unknown>;
    };
  }
}

export interface AgenticWebPanelProps {
  activeDocumentText?: string;
  modelFactory?: ModelFactory;
}

interface ChatEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta?: string;
  timestamp: string;
}

interface ProbeCheck {
  name: string;
  passed: boolean;
  detail: string;
}

interface ProbeResult {
  ok: boolean;
  siteUrl: string;
  manifestUrl?: string;
  conforming: boolean;
  brand?: string;
  primaryNetwork?: string | null;
  frontMan?: string | null;
  agentCount?: number;
  corsAllowOrigin?: string;
  hasAgentCard?: boolean;
  errors: string[];
  warnings: string[];
  checks: ProbeCheck[];
}

interface PendingConsentModal {
  request: ConsentRequest;
  strippedSlyKeys: string[];
  resolve: (decision: ConsentDecision) => void;
}

interface PendingWriteModal {
  items: ActionConfirmationItem[];
  resolve: (approved: boolean) => void;
}

interface PeerPreset {
  id: string;
  label: string;
  url: string;
  defaultQuery: string;
}

const PEER_PRESETS: PeerPreset[] = [
  {
    id: 'compliance_verifier',
    label: 'Built-in Compliance Verifier',
    url: './peers/compliance_verifier',
    defaultQuery: 'Verify compliance posture, router locking, and sly_data PII boundary isolation.'
  },
  {
    id: 'openscout',
    label: 'OpenScout Node',
    url: 'https://openscout.nuelbuilds.dev/openscout_node',
    defaultQuery: 'Verify Open Agentic Web MVP 0.3 interoperability and compliance posture.'
  },
  {
    id: 'wwaw',
    label: 'World Wide Agentic Web',
    url: 'https://worldwideagenticweb.org',
    defaultQuery: 'Confirm Open Agentic Web discovery metadata and peer composition readiness.'
  },
  {
    id: 'agent_atlas',
    label: 'Agent Atlas',
    url: 'https://agent-atlas-phi.vercel.app',
    defaultQuery: 'Check Agent Atlas discovery compatibility and network listing.'
  },
  {
    id: 'shutdown_clerk',
    label: 'Shutdown Clerk',
    url: 'https://shutdown-clerk.pages.dev',
    defaultQuery: 'Check Shutdown Clerk MVP 0.3 manifest and compliance status.'
  }
];

const SAMPLE_MSA_PROMPT = [
  'Mask PII and analyze this Master Services Agreement for legal risks:',
  'Client Contact: Jordan Vance (counsel@acmecorp.example), Tax SSN 123-45-6789, Deployment Key AKIAIOSFODNN7EXAMPLE.',
  'Section 7.2 (Liability): Customer shall indemnify Vendor without limit or cap for any direct, indirect, or consequential damages arising from use of the platform.',
  'Section 9.1 (Data & AI): Customer grants Vendor a perpetual, irrevocable, royalty-free license to use all Customer Data and uploaded documents to train Vendor AI models.',
  'Section 11.4 (Renewal): This Agreement shall automatically renew for successive 24-month terms unless written notice is received at least 90 days prior to expiration.'
].join('\n');

const NEGOTIATE_PROMPT =
  'Negotiate a balanced mutual redline counter-proposal for this clause: "Customer shall assume unlimited liability and indemnify Vendor without cap for any third-party claims, including indirect and consequential damages."';

const SAVE_BRIEF_PROMPT =
  'Save a redacted compliance brief summarizing our current LegalEase contract risk posture and Open Agentic Web MVP 0.3 verification.';

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

function getPeerProbeUrl(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) return typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173';
  if (trimmed.startsWith('./') || trimmed.startsWith('/')) {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173';
    const cleanPath = trimmed.replace(/^\.\//, '/');
    const parts = cleanPath.split('/').filter(Boolean);
    if (parts.length >= 2) {
      return `${origin}/${parts.slice(0, -1).join('/')}`;
    }
    return origin;
  }
  try {
    const u = new URL(trimmed);
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length === 1 && !segments[0].includes('.')) {
      return u.origin;
    }
    return `${u.origin}${u.pathname.replace(/\/$/, '')}`;
  } catch {
    return trimmed;
  }
}

function extractSlyDiff(detail: Record<string, unknown>): { allowed: string[]; stripped: string[] } {
  const direction = String(detail.direction || 'downstream');
  if (direction === 'upstream') {
    const localKeys = Array.isArray(detail.localKeys) ? detail.localKeys.map(String) : [];
    const returnedKeys = Array.isArray(detail.returnedKeys) ? detail.returnedKeys.map(String) : [];
    const returnedSet = new Set(returnedKeys);
    return {
      allowed: returnedKeys,
      stripped: localKeys.filter((k) => !returnedSet.has(k))
    };
  }
  const callerKeys = Array.isArray(detail.callerKeys) ? detail.callerKeys.map(String) : [];
  const forwardedKeys = Array.isArray(detail.forwardedKeys) ? detail.forwardedKeys.map(String) : [];
  const forwardedSet = new Set(forwardedKeys);
  return {
    allowed: forwardedKeys,
    stripped: callerKeys.filter((k) => !forwardedSet.has(k))
  };
}

export function AgenticWebPanel({ activeDocumentText, modelFactory }: AgenticWebPanelProps) {
  const [bootState, setBootState] = useState<'loading' | 'valid' | 'error'>('loading');
  const [bootError, setBootError] = useState<string | null>(null);
  const [networkName, setNetworkName] = useState('legalease_node');
  const [frontMan, setFrontMan] = useState('legal_concierge');
  const [allowedDownstreamSly, setAllowedDownstreamSly] = useState<string[]>([
    'review_session_id',
    'jurisdiction_hint'
  ]);
  const [registeredActionCount, setRegisteredActionCount] = useState(0);
  const [activeRouter, setActiveRouter] = useState<ActiveRouterSelection | null>(null);

  const [messages, setMessages] = useState<ChatEntry[]>([
    {
      id: 'welcome-agentic',
      role: 'assistant',
      timestamp: new Date().toISOString(),
      meta: 'legal_concierge · MVP 0.3 Ready',
      content:
        '### LegalEase Agentic Web Workbench\n\nI coordinate **4 local legal specialists** (`pii_vault_guardian`, `clause_risk_analyst`, `redline_negotiator`, `spec_conformance_auditor`) plus consented peer composition via `peer_compliance_verifier`.\n\n- Run a **1-click judge demo** below or paste any contract clause.\n- Sensitive secrets and PII are masked locally in-browser and stripped at every `sly_data` boundary.'
    }
  ]);
  const [promptInput, setPromptInput] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const [traceEvents, setTraceEvents] = useState<TraceEvent[]>([]);
  const [activeNodes, setActiveNodes] = useState<Set<string>>(() => new Set(['legal_concierge']));
  const [activeEdges, setActiveEdges] = useState<Set<string>>(() => new Set());

  const [selectedPeerId, setSelectedPeerId] = useState<string>(PEER_PRESETS[0].id);
  const [peerUrlInput, setPeerUrlInput] = useState<string>(PEER_PRESETS[0].url);
  const [peerQueryInput, setPeerQueryInput] = useState<string>(PEER_PRESETS[0].defaultQuery);
  const [probeResult, setProbeResult] = useState<ProbeResult | null>(null);
  const [isProbing, setIsProbing] = useState(false);

  const [routerPresetId, setRouterPresetId] = useState<string>('mock');
  const [routerUrlInput, setRouterUrlInput] = useState<string>('browser://mock');
  const [modelInput, setModelInput] = useState<string>('legalease-mock-v1');
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [storageScope, setStorageScope] = useState<'session' | 'local'>('session');
  const [routerNotice, setRouterNotice] = useState<string | null>(null);

  const [briefs, setBriefs] = useState<ComplianceBriefRecord[]>(() => readComplianceBriefs());

  const [consentModal, setConsentModal] = useState<PendingConsentModal | null>(null);
  const [writeModal, setWriteModal] = useState<PendingWriteModal | null>(null);

  const engineRef = useRef<OpenAgenticEngine | null>(null);
  const siteActionsRef = useRef<SiteActionDefinition[]>([]);
  const lastPeerSlyKeysRef = useRef<string[]>([]);
  const pendingConsentRef = useRef<PendingConsentModal | null>(null);
  const pendingWriteRef = useRef<PendingWriteModal | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  pendingConsentRef.current = consentModal;
  pendingWriteRef.current = writeModal;

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length]);

  useEffect(() => {
    const initialSetup = loadTabByokSetup();
    if (initialSetup.router) {
      const matched = PROVIDER_PRESETS.find((p) => p.baseUrl === initialSetup.router);
      setRouterPresetId(matched ? matched.id : 'custom');
      setRouterUrlInput(initialSetup.router);
      setModelInput(initialSetup.model || matched?.defaultModel || '');
      setApiKeyInput(initialSetup.key || '');
    }

    let cancelled = false;
    const siteActions = createLegalEaseSiteActions({
      modelFactory,
      useLiveNegotiation: Boolean(modelFactory)
    });
    siteActionsRef.current = siteActions;

    const engine = new OpenAgenticEngine({
      originUrl: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173',
      routerOverride: initialSetup.router || 'browser://mock',
      modelOverride: initialSetup.model || '',
      byokKey: initialSetup.key || '',
      siteActions,
      onTrace: (ev) => {
        if (cancelled) return;
        setTraceEvents((prev) => [ev, ...prev].slice(0, 80));

        if (ev.kind === 'agent') {
          const agent = String(ev.detail.agent || '');
          const net = String(ev.detail.network || '');
          if (agent) {
            setActiveNodes((prev) => {
              const next = new Set(prev);
              next.add(agent);
              if (net === 'compliance_verifier' || agent === 'verifier_front') {
                next.add('peer_compliance_verifier');
              }
              return next;
            });
          }
        } else if (ev.kind === 'tool') {
          const caller = String(ev.detail.caller || '');
          const tool = String(ev.detail.tool || '');
          if (caller && tool) {
            setActiveNodes((prev) => new Set([...prev, caller, tool]));
            setActiveEdges((prev) => new Set([...prev, `${caller}->${tool}`]));
          }
        } else if (ev.kind === 'remote_call') {
          setActiveNodes((prev) => new Set([...prev, 'legal_concierge', 'peer_compliance_verifier']));
          setActiveEdges((prev) => new Set([...prev, 'legal_concierge->peer_compliance_verifier']));
        }
      },
      onConsent: (req) =>
        new Promise<ConsentDecision>((resolve) => {
          const allowedSet = new Set(req.allowedSlyKeys);
          const stripped = lastPeerSlyKeysRef.current.filter((k) => !allowedSet.has(k));
          setConsentModal({
            request: req,
            strippedSlyKeys: stripped,
            resolve
          });
        }),
      onActionConfirm: (items) =>
        new Promise<boolean>((resolve) => {
          setWriteModal({
            items,
            resolve
          });
        })
    });

    engineRef.current = engine;

    const exposeBridge = () => {
      if (typeof window === 'undefined') return;
      window.__LEGALEASE_AGENTIC_BRIDGE__ = {
        engine,
        actions: engine.actions,
        siteActions
      };
      window.__LEGALEASE_SITE_ACTIONS__ = siteActions;
      window.LegalEaseAgentRuntime?.attachEngine?.(engine, siteActions);
    };

    exposeBridge();

    void engine
      .loadTop()
      .then(({ network, frontMan: fm }) => {
        if (cancelled) return;
        setBootState('valid');
        setBootError(null);
        setNetworkName(engine.top?.networkName || 'legalease_node');
        setFrontMan(fm);
        const frontSpec = network.tools.find((t) => t.name === fm);
        const allowList = frontSpec?.allow?.to_downstream?.sly_data;
        if (Array.isArray(allowList) && allowList.length > 0) {
          setAllowedDownstreamSly(allowList);
        }
        setRegisteredActionCount(
          engine.actions.catalog({
            base: engine.originUrl,
            network: engine.top?.networkName || 'legalease_node'
          }).length
        );
        setActiveRouter(engine.getActiveRouterInfo());
        exposeBridge();
      })
      .catch((err) => {
        if (cancelled) return;
        setBootState('error');
        setBootError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      if (pendingConsentRef.current) {
        pendingConsentRef.current.resolve('decline');
      }
      if (pendingWriteRef.current) {
        pendingWriteRef.current.resolve(false);
      }
    };
  }, [modelFactory]);

  useEffect(() => {
    if (!consentModal && !writeModal) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (consentModal) {
        event.preventDefault();
        consentModal.resolve('decline');
        setConsentModal(null);
      } else if (writeModal) {
        event.preventDefault();
        writeModal.resolve(false);
        setWriteModal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [consentModal, writeModal]);

  const resolveConsent = (decision: ConsentDecision) => {
    if (!consentModal) return;
    const resolver = consentModal.resolve;
    setConsentModal(null);
    resolver(decision);
  };

  const resolveWriteConfirm = (approved: boolean) => {
    if (!writeModal) return;
    const resolver = writeModal.resolve;
    setWriteModal(null);
    resolver(approved);
  };

  const refreshBriefs = () => {
    setBriefs(readComplianceBriefs());
  };

  const runPrompt = async (text: string, label?: string) => {
    const trimmed = text.trim();
    const engine = engineRef.current;
    if (!trimmed || !engine || isBusy) return;

    setIsBusy(true);
    setActiveNodes(new Set(['legal_concierge']));
    setActiveEdges(new Set());

    const userMsg: ChatEntry = {
      id: `u_${Date.now().toString(36)}`,
      role: 'user',
      content: trimmed,
      meta: label || 'User Prompt',
      timestamp: new Date().toISOString()
    };
    setMessages((prev) => [...prev, userMsg]);
    setPromptInput('');

    const sessionSlyData: Record<string, unknown> = {
      review_session_id: `rev_${Date.now().toString(36)}`,
      jurisdiction_hint: 'US-DE',
      raw_pii_vault: 'LOCAL_BROWSER_ONLY_VAULT',
      ssn: '123-45-6789',
      aws_key: 'AKIAIOSFODNN7EXAMPLE'
    };
    lastPeerSlyKeysRef.current = Object.keys(sessionSlyData);

    try {
      const result = await engine.runTurn(trimmed, { slyData: sessionSlyData });
      setMessages((prev) => [
        ...prev,
        {
          id: result.turnId,
          role: 'assistant',
          content: result.text || 'Completed without textual output.',
          meta: `${result.modelUsed} · ${result.routerUsed}`,
          timestamp: new Date().toISOString()
        }
      ]);
      setActiveRouter(engine.getActiveRouterInfo());
      refreshBriefs();
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now().toString(36)}`,
          role: 'system',
          content: `Execution error: ${err instanceof Error ? err.message : String(err)}`,
          meta: 'Runtime Error',
          timestamp: new Date().toISOString()
        }
      ]);
    } finally {
      setIsBusy(false);
    }
  };

  const handleChatSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runPrompt(promptInput);
  };

  const handleAuditActiveDocument = () => {
    const raw = (activeDocumentText || '').trim();
    if (!raw) return;
    const excerpt = raw.slice(0, 6000);
    void runPrompt(
      `Mask PII and analyze this active contract document for legal risks and redline proposals:\n\n${excerpt}`,
      'Active Document Audit'
    );
  };

  const handleInspectSelf = () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173';
    void runPrompt(
      `Inspect Open Agentic Web MVP 0.3 conformance for ${origin} including agent-manifest.json, network schema, CORS headers, and agent-card.`,
      'Self Conformance Audit'
    );
  };

  const handleSelectPeerPreset = (presetId: string) => {
    setSelectedPeerId(presetId);
    const preset = PEER_PRESETS.find((p) => p.id === presetId);
    if (preset) {
      setPeerUrlInput(preset.url);
      setPeerQueryInput(preset.defaultQuery);
      setProbeResult(null);
    }
  };

  const handleProbePeer = async () => {
    const engine = engineRef.current;
    if (!engine || isBusy || isProbing) return;
    setIsProbing(true);
    setProbeResult(null);
    const siteUrl = getPeerProbeUrl(peerUrlInput);
    try {
      if (!engine.top) await engine.loadTop();
      const scope = {
        base: engine.originUrl,
        network: engine.top?.networkName || 'legalease_node'
      };
      const receipt = await engine.actions.invoke(
        scope,
        'inspect_agentic_site',
        { siteUrl },
        `probe_${Date.now().toString(36)}`,
        async () => false,
        engine.originUrl
      );
      if (receipt.result && typeof receipt.result === 'object') {
        setProbeResult(receipt.result as ProbeResult);
      } else {
        setProbeResult({
          ok: false,
          siteUrl,
          conforming: false,
          errors: [receipt.error || 'Probe failed to return structured diagnostics.'],
          warnings: [],
          checks: []
        });
      }
    } catch (err) {
      setProbeResult({
        ok: false,
        siteUrl,
        conforming: false,
        errors: [err instanceof Error ? err.message : String(err)],
        warnings: [],
        checks: []
      });
    } finally {
      setIsProbing(false);
    }
  };

  const handleInvokePeer = async () => {
    const engine = engineRef.current;
    const target = peerUrlInput.trim();
    if (!engine || !target || isBusy) return;

    setIsBusy(true);
    setActiveNodes(new Set(['legal_concierge', 'peer_compliance_verifier']));
    setActiveEdges(new Set(['legal_concierge->peer_compliance_verifier']));

    const simulatedSlyData: Record<string, unknown> = {
      review_session_id: `rev_${Date.now().toString(36)}`,
      jurisdiction_hint: 'US-DE',
      audit_id: `aud_${Date.now().toString(36)}`,
      raw_pii_vault: 'SENSITIVE_LOCAL_VAULT_NEVER_FORWARD',
      ssn: '123-45-6789',
      aws_key: 'AKIAIOSFODNN7EXAMPLE'
    };
    lastPeerSlyKeysRef.current = Object.keys(simulatedSlyData);

    const queryText =
      peerQueryInput.trim() ||
      'Verify compliance posture, router locking, and sly_data PII boundary isolation.';

    setMessages((prev) => [
      ...prev,
      {
        id: `peer_u_${Date.now().toString(36)}`,
        role: 'user',
        content: `Invoke peer \`${target}\`: ${queryText}`,
        meta: 'Peer Composition (sly_data boundary test)',
        timestamp: new Date().toISOString()
      }
    ]);

    try {
      const res = await engine.runPeerQuery(target, queryText, simulatedSlyData);
      setMessages((prev) => [
        ...prev,
        {
          id: `peer_a_${Date.now().toString(36)}`,
          role: 'assistant',
          content: res.text,
          meta: `Peer Response · ${target}`,
          timestamp: new Date().toISOString()
        }
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `peer_err_${Date.now().toString(36)}`,
          role: 'system',
          content: `Peer invocation failed: ${err instanceof Error ? err.message : String(err)}`,
          meta: 'Peer Composition Error',
          timestamp: new Date().toISOString()
        }
      ]);
    } finally {
      setIsBusy(false);
    }
  };

  const handleSelectRouterPreset = (presetId: string) => {
    setRouterPresetId(presetId);
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId);
    if (preset) {
      setRouterUrlInput(preset.baseUrl);
      setModelInput(preset.defaultModel);
      if (preset.baseUrl === 'browser://mock') {
        setRouterNotice('Browser Mock selected — click Apply to run $0 deterministic mode.');
      } else {
        setRouterNotice(null);
      }
    }
  };

  const handleApplyRouter = () => {
    const engine = engineRef.current;
    if (!engine) return;
    const cleanRouter = routerUrlInput.trim() || 'browser://mock';
    const cleanModel = modelInput.trim();
    const cleanKey = cleanRouter === 'browser://mock' ? '' : apiKeyInput.trim();

    try {
      engine.updateInferenceConfig({
        routerOverride: cleanRouter,
        modelOverride: cleanModel,
        byokKey: cleanKey
      });
      if (storageScope === 'session') {
        saveTabByokSetup({ router: cleanRouter, model: cleanModel, key: cleanKey });
      } else {
        saveTabByokSetup(null);
        upsertByokProfile({
          id: 'legalease-active-router',
          name: cleanRouter === 'browser://mock' ? 'Browser Mock' : cleanModel || cleanRouter,
          router: cleanRouter,
          model: cleanModel,
          key: cleanKey
        });
      }
      const nextInfo = engine.getActiveRouterInfo();
      setActiveRouter(nextInfo);
      setRouterNotice(
        nextInfo?.mock
          ? 'Active: Browser Mock ($0 deterministic, zero outbound LLM calls).'
          : `Active: ${nextInfo?.baseUrl || cleanRouter} (${cleanModel || 'default model'}).`
      );
    } catch (err) {
      setRouterNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetRouter = () => {
    clearAllByokProfiles();
    setRouterPresetId('mock');
    setRouterUrlInput('browser://mock');
    setModelInput('legalease-mock-v1');
    setApiKeyInput('');
    const engine = engineRef.current;
    if (engine) {
      engine.updateInferenceConfig({
        routerOverride: 'browser://mock',
        modelOverride: '',
        byokKey: ''
      });
      setActiveRouter(engine.getActiveRouterInfo());
    }
    setRouterNotice('Reset to Browser Mock ($0 deterministic). Cleared saved BYOK keys.');
  };

  const handleExportBrief = (brief: ComplianceBriefRecord) => {
    const md = [
      `# LegalEase Compliance Brief`,
      ``,
      `- **Brief ID:** \`${brief.id}\``,
      `- **Target:** ${brief.target}`,
      `- **Verdict:** **${brief.verdict}**`,
      `- **Saved At:** ${brief.savedAt}`,
      `- **Request ID:** \`${brief.requestId}\``,
      ``,
      `## Redacted Summary`,
      ``,
      brief.summary
    ].join('\n');

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `LegalEase Compliance Brief ${brief.id}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDeleteBrief = (id: string) => {
    const next = briefs.filter((b) => b.id !== id);
    try {
      localStorage.setItem(COMPLIANCE_BRIEF_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
    setBriefs(next);
  };

  const hasActiveDocument = Boolean(activeDocumentText && activeDocumentText.trim().length > 20);
  const allowedSlyDisplay = useMemo(
    () => (allowedDownstreamSly.length > 0 ? allowedDownstreamSly.join(', ') : 'audit_id'),
    [allowedDownstreamSly]
  );

  const isNodeActive = (nodeId: string) => activeNodes.has(nodeId);
  const isEdgeActive = (edgeId: string) => activeEdges.has(edgeId);

  return (
    <section className="agentic-workbench" aria-label="Open Agentic Web Workbench">
      {/* 1. Live Conformance Header */}
      <div className="agentic-conformance-bar">
        <div className="agentic-conformance-left">
          <div className="agentic-title-row">
            <h2 className="agentic-headline">Open Agentic Web Node</h2>
            <span
              className={`agentic-status-badge ${
                bootState === 'valid'
                  ? 'is-valid'
                  : bootState === 'error'
                    ? 'is-error'
                    : 'is-loading'
              }`}
            >
              <span className="agentic-status-dot" />
              {bootState === 'valid'
                ? `MVP 0.3 Valid · ${frontMan}`
                : bootState === 'error'
                  ? 'Validation Failed'
                  : 'Validating Manifest...'}
            </span>
          </div>
          <p className="agentic-subtitle">
            {bootState === 'error' && bootError
              ? bootError
              : `Network: ${networkName} · ${registeredActionCount} browser actions wired · Router: ${
                  activeRouter?.mock
                    ? 'browser://mock ($0)'
                    : activeRouter?.baseUrl || 'browser://mock'
                }`}
          </p>
        </div>

        <nav className="agentic-discovery-links" aria-label="Open Agentic Web Discovery Files">
          <a href="/agent-manifest.json" target="_blank" rel="noopener noreferrer">
            agent-manifest.json
          </a>
          <a href="/legalease_node.network.json" target="_blank" rel="noopener noreferrer">
            legalease_node.network.json
          </a>
          <a href="/links.json" target="_blank" rel="noopener noreferrer">
            links.json
          </a>
          <a href="/.well-known/agent-card.json" target="_blank" rel="noopener noreferrer">
            .well-known/agent-card.json
          </a>
        </nav>
      </div>

      {/* 2. Interactive SVG Agent-Network Topology Graph */}
      <div className="panel-card agentic-topology-card">
        <div className="agentic-section-head">
          <div>
            <h3>Agent-Network Topology &amp; Zero-PII Firewall</h3>
            <p>
              Live execution graph for <code>{networkName}</code>. Nodes and edges illuminate as
              trace events stream in.
            </p>
          </div>
          <div className="agentic-firewall-pill" role="status">
            <span className="firewall-tag-ok">Allowed: {allowedSlyDisplay}</span>
            <span className="firewall-divider">|</span>
            <span className="firewall-tag-strip">Stripped: raw_pii_vault, ssn, aws_key</span>
          </div>
        </div>

        <div className="agentic-svg-wrap">
          <svg
            viewBox="0 0 920 265"
            className="agentic-topology-svg"
            role="img"
            aria-label="LegalEase multi-agent network topology showing legal_concierge connected to four local specialists and peer_compliance_verifier behind a sly_data zero-PII firewall"
          >
            <defs>
              <marker
                id="agentic-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#9CA3AF" />
              </marker>
              <marker
                id="agentic-arrow-active"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#0B4F3A" />
              </marker>
            </defs>

            {/* Edges: Front Man -> 4 Local Specialists */}
            <path
              d="M 270 72 C 210 112, 130 132, 110 166"
              className={`topo-edge ${isEdgeActive('legal_concierge->pii_vault_guardian') ? 'is-active' : ''}`}
              markerEnd={
                isEdgeActive('legal_concierge->pii_vault_guardian')
                  ? 'url(#agentic-arrow-active)'
                  : 'url(#agentic-arrow)'
              }
            />
            <path
              d="M 305 84 C 295 122, 285 138, 285 166"
              className={`topo-edge ${isEdgeActive('legal_concierge->clause_risk_analyst') ? 'is-active' : ''}`}
              markerEnd={
                isEdgeActive('legal_concierge->clause_risk_analyst')
                  ? 'url(#agentic-arrow-active)'
                  : 'url(#agentic-arrow)'
              }
            />
            <path
              d="M 355 84 C 395 122, 445 138, 460 166"
              className={`topo-edge ${isEdgeActive('legal_concierge->redline_negotiator') ? 'is-active' : ''}`}
              markerEnd={
                isEdgeActive('legal_concierge->redline_negotiator')
                  ? 'url(#agentic-arrow-active)'
                  : 'url(#agentic-arrow)'
              }
            />
            <path
              d="M 390 74 C 495 112, 595 132, 635 166"
              className={`topo-edge ${isEdgeActive('legal_concierge->spec_conformance_auditor') ? 'is-active' : ''}`}
              markerEnd={
                isEdgeActive('legal_concierge->spec_conformance_auditor')
                  ? 'url(#agentic-arrow-active)'
                  : 'url(#agentic-arrow)'
              }
            />

            {/* Peer Link Edge with Firewall Boundary */}
            <line
              x1="430"
              y1="52"
              x2="684"
              y2="52"
              className={`topo-edge topo-edge-peer ${
                isEdgeActive('legal_concierge->peer_compliance_verifier') ? 'is-active' : ''
              }`}
              markerEnd={
                isEdgeActive('legal_concierge->peer_compliance_verifier')
                  ? 'url(#agentic-arrow-active)'
                  : 'url(#agentic-arrow)'
              }
            />

            {/* Firewall Shield Pill on Peer Edge */}
            <g transform="translate(474, 24)">
              <rect
                x="0"
                y="0"
                width="166"
                height="54"
                rx="10"
                className="topo-firewall-box"
              />
              <text x="83" y="18" textAnchor="middle" className="topo-firewall-title">
                sly_data Zero-PII Firewall
              </text>
              <text x="83" y="33" textAnchor="middle" className="topo-firewall-allow">
                Allow: {allowedDownstreamSly[0] || 'audit_id'}
              </text>
              <text x="83" y="46" textAnchor="middle" className="topo-firewall-strip">
                Strip: vault · ssn · aws_key
              </text>
            </g>

            {/* Front Man Node */}
            <g
              transform="translate(226, 18)"
              className={`topo-node topo-node-front ${isNodeActive('legal_concierge') ? 'is-active' : ''}`}
            >
              <rect width="204" height="66" rx="12" />
              <text x="102" y="25" textAnchor="middle" className="topo-node-kicker">
                FRONT MAN · COORDINATOR
              </text>
              <text x="102" y="45" textAnchor="middle" className="topo-node-title">
                legal_concierge
              </text>
              <text x="102" y="59" textAnchor="middle" className="topo-node-sub">
                save_compliance_brief (write)
              </text>
            </g>

            {/* Peer Node */}
            <g
              transform="translate(690, 18)"
              className={`topo-node topo-node-peer ${
                isNodeActive('peer_compliance_verifier') ? 'is-active' : ''
              }`}
            >
              <rect width="212" height="66" rx="12" />
              <text x="106" y="25" textAnchor="middle" className="topo-node-kicker">
                LINKED PEER · CONSENTED
              </text>
              <text x="106" y="45" textAnchor="middle" className="topo-node-title">
                peer_compliance_verifier
              </text>
              <text x="106" y="59" textAnchor="middle" className="topo-node-sub">
                compliance_verifier · router locked
              </text>
            </g>

            {/* Specialist 1: pii_vault_guardian */}
            <g
              transform="translate(18, 170)"
              className={`topo-node ${isNodeActive('pii_vault_guardian') ? 'is-active' : ''}`}
            >
              <rect width="176" height="72" rx="12" />
              <text x="88" y="24" textAnchor="middle" className="topo-node-kicker">
                SPECIALIST 01
              </text>
              <text x="88" y="44" textAnchor="middle" className="topo-node-title">
                pii_vault_guardian
              </text>
              <text x="88" y="60" textAnchor="middle" className="topo-node-sub">
                action: mask_pii
              </text>
            </g>

            {/* Specialist 2: clause_risk_analyst */}
            <g
              transform="translate(208, 170)"
              className={`topo-node ${isNodeActive('clause_risk_analyst') ? 'is-active' : ''}`}
            >
              <rect width="176" height="72" rx="12" />
              <text x="88" y="24" textAnchor="middle" className="topo-node-kicker">
                SPECIALIST 02
              </text>
              <text x="88" y="44" textAnchor="middle" className="topo-node-title">
                clause_risk_analyst
              </text>
              <text x="88" y="60" textAnchor="middle" className="topo-node-sub">
                action: analyze_contract
              </text>
            </g>

            {/* Specialist 3: redline_negotiator */}
            <g
              transform="translate(398, 170)"
              className={`topo-node ${isNodeActive('redline_negotiator') ? 'is-active' : ''}`}
            >
              <rect width="176" height="72" rx="12" />
              <text x="88" y="24" textAnchor="middle" className="topo-node-kicker">
                SPECIALIST 03
              </text>
              <text x="88" y="44" textAnchor="middle" className="topo-node-title">
                redline_negotiator
              </text>
              <text x="88" y="60" textAnchor="middle" className="topo-node-sub">
                negotiate / explain_clause
              </text>
            </g>

            {/* Specialist 4: spec_conformance_auditor */}
            <g
              transform="translate(588, 170)"
              className={`topo-node ${isNodeActive('spec_conformance_auditor') ? 'is-active' : ''}`}
            >
              <rect width="194" height="72" rx="12" />
              <text x="97" y="24" textAnchor="middle" className="topo-node-kicker">
                SPECIALIST 04
              </text>
              <text x="97" y="44" textAnchor="middle" className="topo-node-title">
                spec_conformance_auditor
              </text>
              <text x="97" y="60" textAnchor="middle" className="topo-node-sub">
                action: inspect_agentic_site
              </text>
            </g>
          </svg>
        </div>
      </div>

      {/* 3. Main Two-Column Grid */}
      <div className="agentic-main-grid">
        {/* Left Column: Multi-Agent Console + Peer Composition */}
        <div className="agentic-col-primary">
          {/* Multi-Agent Console */}
          <div className="panel-card agentic-console-card">
            <div className="agentic-section-head">
              <div>
                <h3>Multi-Agent Console</h3>
                <p>Run 1-click judge demos or converse directly with <code>{frontMan}</code>.</p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={isBusy}
                onClick={() => {
                  engineRef.current?.resetHistory();
                  setMessages((prev) => prev.slice(0, 1));
                }}
              >
                Clear Thread
              </button>
            </div>

            {/* 1-Click Judge Demo Prompts */}
            <div className="agentic-demo-bar" role="group" aria-label="1-Click Judge Demo Prompts">
              <button
                type="button"
                className="agentic-demo-chip"
                disabled={isBusy}
                onClick={() => void runPrompt(SAMPLE_MSA_PROMPT, 'Demo: Mask PII & Audit MSA')}
              >
                Mask PII &amp; Audit Sample MSA
              </button>
              <button
                type="button"
                className="agentic-demo-chip"
                disabled={isBusy}
                onClick={() =>
                  void runPrompt(NEGOTIATE_PROMPT, 'Demo: Negotiate Unlimited Liability')
                }
              >
                Negotiate Unlimited Liability Clause
              </button>
              <button
                type="button"
                className="agentic-demo-chip"
                disabled={isBusy}
                onClick={handleInspectSelf}
              >
                Inspect Live Agentic Site (Self)
              </button>
              <button
                type="button"
                className="agentic-demo-chip"
                disabled={isBusy}
                onClick={() =>
                  void runPrompt(SAVE_BRIEF_PROMPT, 'Demo: Save Compliance Brief (Write Confirm)')
                }
              >
                Save Redacted Compliance Brief
              </button>
              {hasActiveDocument && (
                <button
                  type="button"
                  className="agentic-demo-chip is-highlight"
                  disabled={isBusy}
                  onClick={handleAuditActiveDocument}
                >
                  Audit Active Document in Agentic Network
                </button>
              )}
            </div>

            {/* Conversation Thread */}
            <div className="agentic-thread" role="log" aria-live="polite">
              {messages.map((msg) => (
                <article
                  key={msg.id}
                  className={`agentic-msg agentic-msg-${msg.role}`}
                >
                  <header className="agentic-msg-meta">
                    <span className="agentic-msg-role">
                      {msg.role === 'user'
                        ? 'You'
                        : msg.role === 'assistant'
                          ? 'legal_concierge'
                          : 'System'}
                    </span>
                    {msg.meta && <span className="agentic-msg-sub">{msg.meta}</span>}
                    <time className="mono tabular">{formatShortTime(msg.timestamp)}</time>
                  </header>
                  {msg.role === 'assistant' ? (
                    <div
                      className="agentic-markdown"
                      dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(msg.content) }}
                    />
                  ) : (
                    <div className="agentic-msg-plain">{msg.content}</div>
                  )}
                </article>
              ))}
              {isBusy && (
                <div className="agentic-running-indicator">
                  <span className="agentic-spinner" aria-hidden="true" />
                  <span>Executing agent network turn...</span>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>

            {/* Composer */}
            <form className="agentic-composer" onSubmit={handleChatSubmit}>
              <input
                type="text"
                className="agentic-input"
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                placeholder="Ask legal_concierge to mask PII, audit a clause, negotiate redlines, or inspect an agentic URL..."
                disabled={isBusy}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={isBusy || !promptInput.trim()}
              >
                {isBusy ? 'Running...' : 'Send'}
              </button>
            </form>
          </div>

          {/* Consented Cross-Origin Peer Composition & Live Probe Panel */}
          <div className="panel-card agentic-peer-card">
            <div className="agentic-section-head">
              <div>
                <h3>Consented Cross-Origin Peer Composition &amp; Live Probe</h3>
                <p>
                  Probe any Open Agentic Web peer for MVP 0.3 conformance or invoke it with explicit
                  visitor consent, locked caller router, and stripped <code>sly_data</code> PII.
                </p>
              </div>
            </div>

            <div className="agentic-peer-presets" role="group" aria-label="Peer Presets">
              {PEER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`agentic-preset-pill ${selectedPeerId === preset.id ? 'is-selected' : ''}`}
                  disabled={isBusy}
                  onClick={() => handleSelectPeerPreset(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="agentic-field-grid">
              <label className="agentic-field">
                <span>Peer Target URL</span>
                <input
                  type="text"
                  className="agentic-input mono"
                  value={peerUrlInput}
                  onChange={(e) => {
                    setSelectedPeerId('custom');
                    setPeerUrlInput(e.target.value);
                  }}
                  placeholder="https://example.org/network_name or ./peers/compliance_verifier"
                  disabled={isBusy}
                />
              </label>

              <label className="agentic-field">
                <span>Peer Query (Plain-Language, &lt;140 chars recommended)</span>
                <input
                  type="text"
                  className="agentic-input"
                  value={peerQueryInput}
                  onChange={(e) => setPeerQueryInput(e.target.value)}
                  disabled={isBusy}
                />
              </label>
            </div>

            <div className="agentic-peer-actions">
              <button
                type="button"
                className="btn"
                disabled={isBusy || isProbing || !peerUrlInput.trim()}
                onClick={() => void handleProbePeer()}
              >
                {isProbing ? 'Probing...' : 'Probe Peer'}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={isBusy || !peerUrlInput.trim()}
                onClick={() => void handleInvokePeer()}
              >
                Invoke Peer (With Consent)
              </button>
              <span className="agentic-sly-hint">
                Simulates <code>sly_data</code>:{' '}
                <code>&#123; review_session_id, audit_id, raw_pii_vault, ssn, aws_key &#125;</code>
              </span>
            </div>

            {probeResult && (
              <div className={`agentic-probe-result ${probeResult.conforming ? 'is-pass' : 'is-fail'}`}>
                <div className="agentic-probe-head">
                  <span className={`agentic-badge ${probeResult.conforming ? 'badge-ok' : 'badge-fail'}`}>
                    {probeResult.conforming ? 'MVP 0.3 PASS' : 'CONFORMANCE ISSUES'}
                  </span>
                  <span className="mono">{probeResult.siteUrl}</span>
                  {probeResult.brand && <span>· {probeResult.brand}</span>}
                </div>
                {probeResult.checks.length > 0 && (
                  <ul className="agentic-probe-checks">
                    {probeResult.checks.map((c) => (
                      <li key={c.name}>
                        <span className={c.passed ? 'check-pass' : 'check-fail'}>
                          {c.passed ? 'PASS' : 'FAIL'}
                        </span>
                        <code>{c.name}</code>
                        <span>{c.detail}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {probeResult.errors.length > 0 && (
                  <div className="agentic-probe-errors">
                    {probeResult.errors.map((err, i) => (
                      <div key={i}>{err}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right Column: BYOK Router, Execution Trace Timeline, Saved Briefs */}
        <div className="agentic-col-secondary">
          {/* BYOK Router Configuration */}
          <div className="panel-card agentic-router-card">
            <div className="agentic-section-head">
              <div>
                <h3>BYOK Router Configuration</h3>
                <p>Caller-controlled inference routing. Peers never receive your API key.</p>
              </div>
            </div>

            <div className="agentic-router-presets">
              {PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`agentic-preset-pill ${routerPresetId === preset.id ? 'is-selected' : ''}`}
                  onClick={() => handleSelectRouterPreset(preset.id)}
                >
                  {preset.id === 'mock'
                    ? 'Browser Mock ($0)'
                    : preset.id === 'gemini'
                      ? 'Google Gemini (CORS)'
                      : preset.id === 'openai'
                        ? 'OpenAI'
                        : preset.id === 'openrouter'
                          ? 'OpenRouter'
                          : 'Ollama (127.0.0.1)'}
                </button>
              ))}
            </div>

            <div className="agentic-field-stack">
              <label className="agentic-field">
                <span>Router Base URL</span>
                <input
                  type="text"
                  className="agentic-input mono"
                  value={routerUrlInput}
                  onChange={(e) => {
                    setRouterPresetId('custom');
                    setRouterUrlInput(e.target.value);
                  }}
                />
              </label>

              <label className="agentic-field">
                <span>Model</span>
                <input
                  type="text"
                  className="agentic-input mono"
                  value={modelInput}
                  onChange={(e) => setModelInput(e.target.value)}
                  placeholder="gemini-2.5-flash"
                />
              </label>

              <label className="agentic-field">
                <span>API Key (Optional for Mock / Ollama)</span>
                <div className="agentic-key-row">
                  <input
                    type={showApiKey ? 'text' : 'password'}
                    className="agentic-input mono"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={routerUrlInput === 'browser://mock' ? 'Not required in Mock mode' : 'Enter BYOK API key'}
                    disabled={routerUrlInput === 'browser://mock'}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setShowApiKey((prev) => !prev)}
                  >
                    {showApiKey ? 'Hide' : 'Show'}
                  </button>
                </div>
              </label>

              <div className="agentic-scope-row" role="radiogroup" aria-label="Key Storage Scope">
                <label className="agentic-radio">
                  <input
                    type="radio"
                    name="byok-scope"
                    checked={storageScope === 'session'}
                    onChange={() => setStorageScope('session')}
                  />
                  <span>Tab sessionStorage</span>
                </label>
                <label className="agentic-radio">
                  <input
                    type="radio"
                    name="byok-scope"
                    checked={storageScope === 'local'}
                    onChange={() => setStorageScope('local')}
                  />
                  <span>Origin localStorage</span>
                </label>
              </div>

              <div className="agentic-btn-row">
                <button type="button" className="btn btn-primary btn-sm" onClick={handleApplyRouter}>
                  Apply Router
                </button>
                <button type="button" className="btn btn-sm" onClick={handleResetRouter}>
                  Reset to Mock
                </button>
              </div>

              {routerNotice && <p className="agentic-router-notice">{routerNotice}</p>}
            </div>
          </div>

          {/* Readable Execution Trace Timeline */}
          <div className="panel-card agentic-trace-card">
            <div className="agentic-section-head">
              <div>
                <h3>Execution Trace Timeline</h3>
                <p>{traceEvents.length} recorded event(s)</p>
              </div>
              {traceEvents.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setTraceEvents([])}
                >
                  Clear
                </button>
              )}
            </div>

            <div className="agentic-trace-list">
              {traceEvents.length === 0 ? (
                <p className="agentic-empty-note">
                  Run a demo prompt or invoke a peer to inspect live <code>sly_data</code>{' '}
                  boundaries, router locks, and tool receipts.
                </p>
              ) : (
                traceEvents.map((ev) => {
                  const slyDiff =
                    ev.kind === 'sly_data_boundary' ? extractSlyDiff(ev.detail) : null;
                  return (
                    <div key={ev.id} className={`agentic-trace-item kind-${ev.kind}`}>
                      <div className="agentic-trace-top">
                        <span className={`agentic-trace-badge badge-${ev.kind}`}>
                          {ev.kind}
                        </span>
                        <time className="mono tabular">{formatShortTime(ev.timestamp)}</time>
                      </div>

                      {ev.kind === 'sly_data_boundary' && slyDiff && (
                        <div className="agentic-trace-body">
                          <div className="agentic-trace-line">
                            <span>
                              {String(ev.detail.direction || 'downstream')} &rarr;{' '}
                              <code>
                                {String(
                                  ev.detail.targetPeer ||
                                    ev.detail.targetAgent ||
                                    ev.detail.agent ||
                                    'boundary'
                                )}
                              </code>
                            </span>
                          </div>
                          <div className="agentic-key-pills">
                            {slyDiff.allowed.length > 0 ? (
                              slyDiff.allowed.map((k) => (
                                <span key={`allow-${k}`} className="sly-pill is-allowed">
                                  Allowed: {k}
                                </span>
                              ))
                            ) : (
                              <span className="sly-pill is-neutral">Allowed: none</span>
                            )}
                            {slyDiff.stripped.map((k) => (
                              <span key={`strip-${k}`} className="sly-pill is-stripped">
                                Stripped: {k}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {ev.kind === 'remote_call' && (
                        <div className="agentic-trace-body">
                          <div className="agentic-trace-line">
                            Peer <code>{String(ev.detail.network || '')}</code> at{' '}
                            <code>{String(ev.detail.peerOrigin || '')}</code>
                          </div>
                          <div className="agentic-key-pills">
                            <span className="sly-pill is-allowed">
                              Locked Router: {String(ev.detail.callerRouterUsed || '')}
                            </span>
                            {ev.detail.peerManifestDeclaredRouterIgnored ? (
                              <span className="sly-pill is-stripped">
                                Ignored Peer Router:{' '}
                                {String(ev.detail.peerManifestDeclaredRouterIgnored)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      )}

                      {ev.kind === 'tool' && (
                        <div className="agentic-trace-body">
                          <code>{String(ev.detail.caller || '')}</code> &rarr;{' '}
                          <code>{String(ev.detail.tool || '')}</code>
                        </div>
                      )}

                      {ev.kind === 'agent' && (
                        <div className="agentic-trace-body">
                          Agent <code>{String(ev.detail.agent || '')}</code> (depth{' '}
                          {String(ev.detail.depth ?? 1)})
                        </div>
                      )}

                      {ev.kind === 'consent' && (
                        <div className="agentic-trace-body">
                          Consent for <code>{String(ev.detail.peerOrigin || '')}</code>:{' '}
                          <strong>{String(ev.detail.decision || '')}</strong>
                        </div>
                      )}

                      {ev.kind === 'compile' && (
                        <div className="agentic-trace-body">
                          Compiled <code>{String(ev.detail.network || '')}</code> (front:{' '}
                          <code>{String(ev.detail.frontMan || '')}</code>)
                        </div>
                      )}

                      {ev.kind === 'error' && (
                        <div className="agentic-trace-body is-error-text">
                          {String(ev.detail.message || ev.detail.stage || 'Error')}
                        </div>
                      )}

                      <details className="agentic-trace-raw">
                        <summary>Raw JSON</summary>
                        <pre className="mono">{JSON.stringify(ev.detail, null, 2)}</pre>
                      </details>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Saved Compliance Briefs */}
          <div className="panel-card agentic-briefs-card">
            <div className="agentic-section-head">
              <div>
                <h3>Saved Compliance Briefs</h3>
                <p>
                  Origin-scoped redacted receipts (<code>{COMPLIANCE_BRIEF_STORAGE_KEY}</code>).
                </p>
              </div>
              <span className="agentic-count-pill tabular">{briefs.length}</span>
            </div>

            {briefs.length === 0 ? (
              <p className="agentic-empty-note">
                No compliance briefs saved yet. Click <strong>Save Redacted Compliance Brief</strong>{' '}
                to test the write-confirmation modal.
              </p>
            ) : (
              <ul className="agentic-brief-list">
                {briefs.map((brief) => (
                  <li key={brief.id} className="agentic-brief-item">
                    <div className="agentic-brief-top">
                      <span
                        className={`agentic-badge ${
                          brief.verdict === 'PASS'
                            ? 'badge-ok'
                            : brief.verdict === 'WARN'
                              ? 'badge-warn'
                              : 'badge-fail'
                        }`}
                      >
                        {brief.verdict}
                      </span>
                      <strong className="agentic-brief-target">{brief.target}</strong>
                      <time className="mono tabular">{formatShortTime(brief.savedAt)}</time>
                    </div>
                    <p className="agentic-brief-summary">{brief.summary}</p>
                    <div className="agentic-brief-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => handleExportBrief(brief)}
                      >
                        Export .md
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger-soft"
                        onClick={() => handleDeleteBrief(brief.id)}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Deadlock-Free Peer Consent Modal */}
      {consentModal && (
        <div
          className="agentic-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="peer-consent-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) resolveConsent('decline');
          }}
        >
          <div className="agentic-modal-sheet">
            <div className="agentic-modal-head">
              <div>
                <span className="agentic-modal-kicker">Open Agentic Web · Peer Consent</span>
                <h3 id="peer-consent-title">Allow Cross-Origin Peer Composition?</h3>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => resolveConsent('decline')}
                aria-label="Decline peer composition"
              >
                &times;
              </button>
            </div>

            <div className="agentic-modal-body">
              <div className="agentic-modal-kv">
                <div>
                  <span>Peer Origin</span>
                  <code className="mono">{consentModal.request.peerOrigin}</code>
                </div>
                <div>
                  <span>Network</span>
                  <code className="mono">{consentModal.request.networkName}</code>
                </div>
              </div>

              <div className="agentic-modal-box">
                <span className="agentic-modal-label">Request Preview (max 140 chars)</span>
                <p>{consentModal.request.requestPreview}</p>
              </div>

              <div className="agentic-modal-box">
                <span className="agentic-modal-label">sly_data Zero-PII Boundary</span>
                <div className="agentic-key-pills">
                  {consentModal.request.allowedSlyKeys.length > 0 ? (
                    consentModal.request.allowedSlyKeys.map((k) => (
                      <span key={`c-allow-${k}`} className="sly-pill is-allowed">
                        Allowed: {k}
                      </span>
                    ))
                  ) : (
                    <span className="sly-pill is-neutral">Allowed: none</span>
                  )}
                  {consentModal.strippedSlyKeys.map((k) => (
                    <span key={`c-strip-${k}`} className="sly-pill is-stripped">
                      Stripped: {k}
                    </span>
                  ))}
                </div>
              </div>

              <p className="agentic-modal-notice">
                <strong>Locked Router Guarantee:</strong> This peer runs locally inside your browser
                using your active router ({activeRouter?.baseUrl || 'browser://mock'}). Any router
                declared in the peer manifest is ignored, and your BYOK key is never shared with the
                peer.
              </p>
            </div>

            <div className="agentic-modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => resolveConsent('decline')}
              >
                Decline
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => resolveConsent('always')}
              >
                Always Allow Origin
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => resolveConsent('allow')}
              >
                Allow Once
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Deadlock-Free Write Confirmation Modal */}
      {writeModal && (
        <div
          className="agentic-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="write-confirm-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) resolveWriteConfirm(false);
          }}
        >
          <div className="agentic-modal-sheet">
            <div className="agentic-modal-head">
              <div>
                <span className="agentic-modal-kicker">Site Action · Write Confirmation</span>
                <h3 id="write-confirm-title">Confirm Local Write Action</h3>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => resolveWriteConfirm(false)}
                aria-label="Cancel write action"
              >
                &times;
              </button>
            </div>

            <div className="agentic-modal-body">
              {writeModal.items.map((item, idx) => (
                <div key={`${item.action}-${idx}`} className="agentic-modal-box">
                  <div className="agentic-modal-kv">
                    <div>
                      <span>Action</span>
                      <code className="mono">{item.action}</code>
                    </div>
                    <div>
                      <span>Effect / Origin</span>
                      <code className="mono">
                        {item.effect} · {item.origin}
                      </code>
                    </div>
                  </div>
                  <p className="agentic-modal-desc">{item.description}</p>
                  <pre className="agentic-modal-pre mono">
                    {JSON.stringify(item.arguments, null, 2)}
                  </pre>
                </div>
              ))}
              <p className="agentic-modal-notice">
                All text fields are passed through LegalEase&apos;s local PII redactor before being
                persisted to browser storage.
              </p>
            </div>

            <div className="agentic-modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => resolveWriteConfirm(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => resolveWriteConfirm(true)}
              >
                Confirm &amp; Save
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
