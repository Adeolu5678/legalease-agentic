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

type AgenticStepTab = 'ask' | 'peer' | 'network';

interface ChatEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta?: string;
  timestamp: string;
  agentsRun?: string[];
  turnTrace?: TraceEvent[];
  verdict?: { label: string; tone: 'ok' | 'warn' | 'fail' };
}

interface PeerRunResult {
  target: string;
  text: string;
  routerLocked: string;
  ignoredPeerRouter?: string;
  allowedKeys: string[];
  strippedKeys: string[];
  timestamp: string;
  isError?: boolean;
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
    label: 'OpenScout',
    url: 'https://openscout.nuelbuilds.dev/openscout_node',
    defaultQuery: 'Verify Open Agentic Web MVP 0.3 interoperability and compliance posture.'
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

const AGENT_LABELS: Record<string, string> = {
  legal_concierge: 'Concierge',
  pii_vault_guardian: 'PII Vault',
  clause_risk_analyst: 'Risk Analyst',
  redline_negotiator: 'Redline Negotiator',
  spec_conformance_auditor: 'Site Auditor',
  peer_compliance_verifier: 'Peer Verifier',
  verifier_front: 'Peer Verifier'
};

const BLOCKED_LOCAL_KEYS = ['raw_pii_vault', 'ssn', 'aws_key'];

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

function humanizeAgent(id: string): string {
  return AGENT_LABELS[id] || id.replace(/_/g, ' ');
}

function inferVerdict(content: string): { label: string; tone: 'ok' | 'warn' | 'fail' } {
  const upper = content.toUpperCase();
  if (upper.includes('NON-CONFORMING') || upper.includes('EXECUTION ERROR')) {
    return { label: 'Needs Attention', tone: 'fail' };
  }
  if (upper.includes('HIGH') || upper.includes('CRITICAL') || upper.includes('UNLIMITED LIABILITY')) {
    return { label: 'Risks Flagged', tone: 'warn' };
  }
  if (upper.includes('SAVED') && upper.includes('BRIEF')) {
    return { label: 'Brief Saved', tone: 'ok' };
  }
  if (upper.includes('CONFORMING') || upper.includes('MVP 0.3') || upper.includes('PASS')) {
    return { label: 'Verified', tone: 'ok' };
  }
  return { label: 'Completed Locally', tone: 'ok' };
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

function TraceEventCard({ ev }: { ev: TraceEvent }) {
  const slyDiff = ev.kind === 'sly_data_boundary' ? extractSlyDiff(ev.detail) : null;

  return (
    <div className={`agentic-trace-item kind-${ev.kind}`}>
      <div className="agentic-trace-top">
        <span className={`agentic-trace-badge badge-${ev.kind}`}>{ev.kind}</span>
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
              Router Locked: {String(ev.detail.callerRouterUsed || '')}
            </span>
            {ev.detail.peerManifestDeclaredRouterIgnored ? (
              <span className="sly-pill is-stripped">
                Ignored Peer Router: {String(ev.detail.peerManifestDeclaredRouterIgnored)}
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
          Agent <code>{String(ev.detail.agent || '')}</code> (depth {String(ev.detail.depth ?? 1)})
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
}

export function AgenticWebPanel({ activeDocumentText, modelFactory }: AgenticWebPanelProps) {
  const [activeTab, setActiveTab] = useState<AgenticStepTab>('ask');
  const [specDrawerOpen, setSpecDrawerOpen] = useState(false);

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

  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [expandedTraceIds, setExpandedTraceIds] = useState<Set<string>>(() => new Set());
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
  const [peerRunResult, setPeerRunResult] = useState<PeerRunResult | null>(null);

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
  const turnAgentsRef = useRef<string[]>([]);
  const turnTraceRef = useRef<TraceEvent[]>([]);
  const peerTraceRef = useRef<TraceEvent[]>([]);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const specPopoverRef = useRef<HTMLDivElement | null>(null);

  pendingConsentRef.current = consentModal;
  pendingWriteRef.current = writeModal;

  useEffect(() => {
    if (messages.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [messages.length]);

  useEffect(() => {
    if (!specDrawerOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (specPopoverRef.current && !specPopoverRef.current.contains(event.target as Node)) {
        setSpecDrawerOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSpecDrawerOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [specDrawerOpen]);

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

    const recordAgentHop = (agentId: string) => {
      if (!agentId) return;
      const normalized = agentId === 'verifier_front' ? 'peer_compliance_verifier' : agentId;
      if (!turnAgentsRef.current.includes(normalized)) {
        turnAgentsRef.current.push(normalized);
      }
    };

    const engine = new OpenAgenticEngine({
      originUrl: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173',
      routerOverride: initialSetup.router || 'browser://mock',
      modelOverride: initialSetup.model || '',
      byokKey: initialSetup.key || '',
      siteActions,
      onTrace: (ev) => {
        if (cancelled) return;
        setTraceEvents((prev) => [ev, ...prev].slice(0, 80));
        turnTraceRef.current.push(ev);
        peerTraceRef.current.push(ev);

        if (ev.kind === 'agent') {
          const agent = String(ev.detail.agent || '');
          const net = String(ev.detail.network || '');
          if (agent) {
            recordAgentHop(agent);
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
          if (caller) recordAgentHop(caller);
          if (tool && AGENT_LABELS[tool]) recordAgentHop(tool);
          if (caller && tool) {
            setActiveNodes((prev) => new Set([...prev, caller, tool]));
            setActiveEdges((prev) => new Set([...prev, `${caller}->${tool}`]));
          }
        } else if (ev.kind === 'remote_call') {
          recordAgentHop('legal_concierge');
          recordAgentHop('peer_compliance_verifier');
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

  const toggleTurnTrace = (messageId: string) => {
    setExpandedTraceIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  };

  const runPrompt = async (text: string, label?: string) => {
    const trimmed = text.trim();
    const engine = engineRef.current;
    if (!trimmed || !engine || isBusy) return;

    setIsBusy(true);
    setActiveNodes(new Set(['legal_concierge']));
    setActiveEdges(new Set());
    turnAgentsRef.current = ['legal_concierge'];
    turnTraceRef.current = [];

    const userMsg: ChatEntry = {
      id: `u_${Date.now().toString(36)}`,
      role: 'user',
      content: trimmed,
      meta: label,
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
      const answerText = result.text || 'Completed without textual output.';
      const capturedAgents = [...turnAgentsRef.current];
      const capturedTrace = [...turnTraceRef.current];

      setMessages((prev) => [
        ...prev,
        {
          id: result.turnId,
          role: 'assistant',
          content: answerText,
          meta: `${result.modelUsed} · ${result.routerUsed}`,
          timestamp: new Date().toISOString(),
          agentsRun: capturedAgents,
          turnTrace: capturedTrace,
          verdict: inferVerdict(answerText)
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
      'Loaded Document Audit'
    );
  };

  const handleInspectSelf = () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5173';
    void runPrompt(
      `Inspect Open Agentic Web MVP 0.3 conformance for ${origin} including agent-manifest.json, network schema, CORS headers, and agent-card.`,
      'Site Conformance Check'
    );
  };

  const handleSelectPeerPreset = (presetId: string) => {
    setSelectedPeerId(presetId);
    if (presetId === 'custom') {
      setPeerUrlInput('');
      setProbeResult(null);
      setPeerRunResult(null);
      return;
    }
    const preset = PEER_PRESETS.find((p) => p.id === presetId);
    if (preset) {
      setPeerUrlInput(preset.url);
      setPeerQueryInput(preset.defaultQuery);
      setProbeResult(null);
      setPeerRunResult(null);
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
    setPeerRunResult(null);
    peerTraceRef.current = [];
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

    try {
      const res = await engine.runPeerQuery(target, queryText, simulatedSlyData);
      const remoteEvent = peerTraceRef.current.find((ev) => ev.kind === 'remote_call');
      const slyEvent = peerTraceRef.current.find(
        (ev) => ev.kind === 'sly_data_boundary' && String(ev.detail.direction || 'downstream') === 'downstream'
      );
      const slyDiff = slyEvent ? extractSlyDiff(slyEvent.detail) : { allowed: allowedDownstreamSly, stripped: BLOCKED_LOCAL_KEYS };

      setPeerRunResult({
        target,
        text: res.text,
        routerLocked: String(remoteEvent?.detail.callerRouterUsed || activeRouter?.baseUrl || 'browser://mock'),
        ignoredPeerRouter: remoteEvent?.detail.peerManifestDeclaredRouterIgnored
          ? String(remoteEvent.detail.peerManifestDeclaredRouterIgnored)
          : undefined,
        allowedKeys: slyDiff.allowed,
        strippedKeys: slyDiff.stripped,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      setPeerRunResult({
        target,
        text: err instanceof Error ? err.message : String(err),
        routerLocked: activeRouter?.baseUrl || 'browser://mock',
        allowedKeys: [],
        strippedKeys: BLOCKED_LOCAL_KEYS,
        timestamp: new Date().toISOString(),
        isError: true
      });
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
    () => (allowedDownstreamSly.length > 0 ? allowedDownstreamSly : ['review_session_id', 'jurisdiction_hint']),
    [allowedDownstreamSly]
  );

  const isNodeActive = (nodeId: string) => activeNodes.has(nodeId);
  const isEdgeActive = (edgeId: string) => activeEdges.has(edgeId);

  return (
    <section className="agentic-shell" aria-label="Open Agentic Web">
      {/* 1. Calm Centered Hero + Quiet Status Pill with Popover */}
      <header className="agentic-hero">
        <div className="agentic-pill-anchor" ref={specPopoverRef}>
          <button
            type="button"
            className={`agentic-quiet-pill ${
              bootState === 'valid'
                ? 'is-valid'
                : bootState === 'error'
                  ? 'is-error'
                  : 'is-loading'
            }`}
            aria-expanded={specDrawerOpen}
            onClick={() => setSpecDrawerOpen((prev) => !prev)}
          >
            <span className="agentic-status-dot" />
            <span>
              {bootState === 'valid'
                ? 'Open Agentic Web · MVP 0.3 Valid'
                : bootState === 'error'
                  ? 'Open Agentic Web · Manifest Error'
                  : 'Open Agentic Web · Validating...'}
            </span>
            <span className="agentic-pill-caret" aria-hidden="true">
              {specDrawerOpen ? '▴' : '▾'}
            </span>
          </button>

          {specDrawerOpen && (
            <div className="agentic-spec-popover" role="region" aria-label="Manifest and Spec Details">
              <div className="agentic-spec-meta">
                <div>
                  <span className="agentic-spec-label">Network</span>
                  <code className="mono">{networkName}</code>
                </div>
                <div>
                  <span className="agentic-spec-label">Coordinator</span>
                  <code className="mono">{frontMan}</code>
                </div>
                <div>
                  <span className="agentic-spec-label">Router</span>
                  <code className="mono">
                    {activeRouter?.mock ? 'browser://mock ($0)' : activeRouter?.baseUrl || 'browser://mock'}
                  </code>
                </div>
                <div>
                  <span className="agentic-spec-label">Actions</span>
                  <code className="mono">{registeredActionCount} wired</code>
                </div>
              </div>
              {bootError && <p className="agentic-spec-error">{bootError}</p>}
              <div className="agentic-spec-links">
                <a href="/agent-manifest.json" target="_blank" rel="noopener noreferrer">
                  /agent-manifest.json
                </a>
                <a href="/legalease_node.network.json" target="_blank" rel="noopener noreferrer">
                  /legalease_node.network.json
                </a>
                <a href="/links.json" target="_blank" rel="noopener noreferrer">
                  /links.json
                </a>
                <a href="/.well-known/agent-card.json" target="_blank" rel="noopener noreferrer">
                  /.well-known/agent-card.json
                </a>
              </div>
            </div>
          )}
        </div>

        <h1 className="agentic-hero-title">Private legal agents, built for the open web.</h1>
        <p className="agentic-hero-subtitle">
          Sensitive details are masked in your browser before any agent or external site touches your contract.
        </p>

        {/* Clean 3-Tab Step Navigation */}
        <nav className="agentic-step-nav" role="tablist" aria-label="Agentic Web Views">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ask'}
            className={`agentic-step-tab ${activeTab === 'ask' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('ask')}
          >
            Ask Agents
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'peer'}
            className={`agentic-step-tab ${activeTab === 'peer' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('peer')}
          >
            Connect Peer
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'network'}
            className={`agentic-step-tab ${activeTab === 'network' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('network')}
          >
            Network &amp; Router
          </button>
        </nav>
      </header>

      {/* ====================================================================
          TAB 1: ASK AGENTS (Default calm single-column experience)
         ==================================================================== */}
      {activeTab === 'ask' && (
        <div className="agentic-ask-canvas" role="tabpanel" aria-label="Ask Agents">
          {messages.length === 0 ? (
            <div className="agentic-starter-stage">
              <div className="agentic-starter-grid">
                <button
                  type="button"
                  className="agentic-starter-card"
                  disabled={isBusy}
                  onClick={() => void runPrompt(SAMPLE_MSA_PROMPT, 'Sample Contract Audit')}
                >
                  <span className="agentic-starter-title">Audit a sample contract</span>
                  <span className="agentic-starter-desc">
                    Masks SSN, email &amp; API keys locally, then flags risky clauses.
                  </span>
                </button>

                <button
                  type="button"
                  className="agentic-starter-card"
                  disabled={isBusy}
                  onClick={() => void runPrompt(NEGOTIATE_PROMPT, 'Clause Negotiation')}
                >
                  <span className="agentic-starter-title">Negotiate a harsh clause</span>
                  <span className="agentic-starter-desc">
                    Drafts a balanced counter-proposal for unlimited liability.
                  </span>
                </button>

                <button
                  type="button"
                  className="agentic-starter-card"
                  disabled={isBusy}
                  onClick={handleInspectSelf}
                >
                  <span className="agentic-starter-title">Check an agentic site</span>
                  <span className="agentic-starter-desc">
                    Verifies live manifest, CORS headers, and security rules.
                  </span>
                </button>
              </div>

              {hasActiveDocument && (
                <div className="agentic-loaded-doc-row">
                  <button
                    type="button"
                    className="agentic-loaded-doc-pill"
                    disabled={isBusy}
                    onClick={handleAuditActiveDocument}
                  >
                    <span className="agentic-status-dot" />
                    Audit my loaded document
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="agentic-conversation-stage">
              <div className="agentic-conversation-bar">
                <span className="agentic-conversation-label">Active session</span>
                <div className="agentic-conversation-actions">
                  {hasActiveDocument && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      onClick={handleAuditActiveDocument}
                    >
                      Audit my loaded document
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={isBusy}
                    onClick={() => {
                      engineRef.current?.resetHistory();
                      setMessages([]);
                      setExpandedTraceIds(new Set());
                    }}
                  >
                    New conversation
                  </button>
                </div>
              </div>

              <div className="agentic-results-stack" role="log" aria-live="polite">
                {messages.map((msg) => {
                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="agentic-user-bubble">
                        <div className="agentic-user-bubble-head">
                          <span>{msg.meta || 'You'}</span>
                          <time className="mono tabular">{formatShortTime(msg.timestamp)}</time>
                        </div>
                        <div className="agentic-msg-plain">{msg.content}</div>
                      </div>
                    );
                  }

                  if (msg.role === 'system') {
                    return (
                      <div key={msg.id} className="agentic-system-card">
                        <strong>{msg.meta || 'Notice'}</strong>
                        <p>{msg.content}</p>
                      </div>
                    );
                  }

                  const traceCount = msg.turnTrace?.length ?? 0;
                  const traceOpen = expandedTraceIds.has(msg.id);
                  const flowAgents =
                    msg.agentsRun && msg.agentsRun.length > 0 ? msg.agentsRun : ['legal_concierge'];

                  return (
                    <article key={msg.id} className="agentic-result-card">
                      <div className="agentic-result-head">
                        <span
                          className={`agentic-verdict-pill tone-${msg.verdict?.tone || 'ok'}`}
                        >
                          {msg.verdict?.label || 'Completed'}
                        </span>
                        <time className="mono tabular agentic-result-time">
                          {formatShortTime(msg.timestamp)}
                        </time>
                      </div>

                      <div
                        className="agentic-markdown"
                        dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(msg.content) }}
                      />

                      <div className="agentic-flow-strip">
                        <div className="agentic-flow-hops" aria-label="Agents that ran">
                          {flowAgents.map((agentId, idx) => (
                            <span key={`${msg.id}-${agentId}`} className="agentic-flow-hop-wrap">
                              {idx > 0 && (
                                <span className="agentic-flow-arrow" aria-hidden="true">
                                  &rarr;
                                </span>
                              )}
                              <span className="agentic-flow-chip">{humanizeAgent(agentId)}</span>
                            </span>
                          ))}
                        </div>

                        <div className="agentic-flow-actions">
                          <button
                            type="button"
                            className="agentic-inline-btn"
                            disabled={isBusy}
                            onClick={() => void runPrompt(SAVE_BRIEF_PROMPT, 'Save Compliance Brief')}
                          >
                            Save Brief
                          </button>
                          <button
                            type="button"
                            className="agentic-inline-btn"
                            aria-expanded={traceOpen}
                            onClick={() => toggleTurnTrace(msg.id)}
                          >
                            {traceOpen ? 'Hide Trace' : `View Trace (${traceCount})`}
                          </button>
                        </div>
                      </div>

                      {traceOpen && (
                        <div className="agentic-inline-trace">
                          {traceCount === 0 ? (
                            <p className="agentic-empty-note">No trace events recorded for this turn.</p>
                          ) : (
                            msg.turnTrace?.map((ev) => <TraceEventCard key={ev.id} ev={ev} />)
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}

                {isBusy && (
                  <div className="agentic-running-card">
                    <span className="agentic-spinner" aria-hidden="true" />
                    <span>Running local legal agents...</span>
                  </div>
                )}
                <div ref={chatEndRef} />
              </div>
            </div>
          )}

          {/* Clean Inviting Prompt Input Bar */}
          <form className="agentic-prompt-bar" onSubmit={handleChatSubmit}>
            <input
              type="text"
              className="agentic-prompt-input"
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder="Paste a contract clause or ask LegalEase agents..."
              disabled={isBusy}
              aria-label="Ask LegalEase agents"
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
      )}

      {/* ====================================================================
          TAB 2: CONNECT PEER (Focused Peer-to-Peer & Privacy Firewall)
         ==================================================================== */}
      {activeTab === 'peer' && (
        <div className="agentic-peer-canvas" role="tabpanel" aria-label="Connect Peer">
          <p className="agentic-tab-intro">
            Call another open agentic website while proving your private details never leave your browser.
          </p>

          <div className="panel-card agentic-peer-sheet">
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
              <button
                type="button"
                className={`agentic-preset-pill ${selectedPeerId === 'custom' ? 'is-selected' : ''}`}
                disabled={isBusy}
                onClick={() => handleSelectPeerPreset('custom')}
              >
                Custom URL
              </button>
            </div>

            <div className="agentic-field-grid">
              <label className="agentic-field">
                <span>Peer URL</span>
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
                <span>Request Message</span>
                <input
                  type="text"
                  className="agentic-input"
                  value={peerQueryInput}
                  onChange={(e) => setPeerQueryInput(e.target.value)}
                  placeholder="Verify compliance posture and PII isolation."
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
                {isProbing ? 'Testing...' : 'Test Connection'}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={isBusy || !peerUrlInput.trim()}
                onClick={() => void handleInvokePeer()}
              >
                {isBusy ? 'Calling Peer...' : 'Call Peer Privately'}
              </button>
            </div>

            {probeResult && (
              <div className={`agentic-probe-result ${probeResult.conforming ? 'is-pass' : 'is-fail'}`}>
                <div className="agentic-probe-head">
                  <span className={`agentic-badge ${probeResult.conforming ? 'badge-ok' : 'badge-fail'}`}>
                    {probeResult.conforming ? 'PASS' : 'ISSUES FOUND'}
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

          {/* 2-Column Privacy Firewall Summary */}
          <div className="agentic-firewall-grid" aria-label="Privacy Firewall Summary">
            <div className="agentic-firewall-col is-shared">
              <div className="agentic-firewall-col-head">
                <span className="agentic-firewall-dot is-ok" />
                <h3>Shared with Peer</h3>
              </div>
              <p>Only non-sensitive coordination keys leave your browser.</p>
              <div className="agentic-key-pills">
                {allowedSlyDisplay.map((k) => (
                  <span key={k} className="sly-pill is-allowed">
                    {k}
                  </span>
                ))}
              </div>
            </div>

            <div className="agentic-firewall-col is-blocked">
              <div className="agentic-firewall-col-head">
                <span className="agentic-firewall-dot is-block" />
                <h3>Blocked Locally</h3>
              </div>
              <p>Stripped automatically before any peer request is dispatched.</p>
              <div className="agentic-key-pills">
                {BLOCKED_LOCAL_KEYS.map((k) => (
                  <span key={k} className="sly-pill is-stripped">
                    {k}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* Peer Execution Result + Router Locked Confirmation */}
          {peerRunResult && (
            <div className={`panel-card agentic-peer-result ${peerRunResult.isError ? 'is-error' : ''}`}>
              {!peerRunResult.isError && (
                <div className="agentic-router-locked-bar">
                  <span className="agentic-badge badge-ok">Router Locked</span>
                  <span>
                    Ran on your router <code className="mono">{peerRunResult.routerLocked}</code>
                    {peerRunResult.ignoredPeerRouter
                      ? ` · ignored peer router (${peerRunResult.ignoredPeerRouter})`
                      : ' · API key never shared'}
                  </span>
                </div>
              )}

              <div className="agentic-result-head">
                <span className="mono agentic-peer-result-target">{peerRunResult.target}</span>
                <time className="mono tabular agentic-result-time">
                  {formatShortTime(peerRunResult.timestamp)}
                </time>
              </div>

              {peerRunResult.isError ? (
                <p className="agentic-probe-errors">{peerRunResult.text}</p>
              ) : (
                <div
                  className="agentic-markdown"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(peerRunResult.text) }}
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* ====================================================================
          TAB 3: NETWORK & ROUTER (Judges & Power Users)
         ==================================================================== */}
      {activeTab === 'network' && (
        <div className="agentic-network-canvas" role="tabpanel" aria-label="Network and Router">
          {/* Live Agent Network Topology */}
          <div className="panel-card agentic-topology-card">
            <div className="agentic-section-head">
              <div>
                <h3>Live Agent Network Topology</h3>
                <p>
                  Execution graph for <code>{networkName}</code>. Active hops illuminate as agents execute.
                </p>
              </div>
              <div className="agentic-firewall-pill" role="status">
                <span className="firewall-tag-ok">Shared: {allowedSlyDisplay.join(', ')}</span>
                <span className="firewall-divider">|</span>
                <span className="firewall-tag-strip">Blocked: raw_pii_vault, ssn, aws_key</span>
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

                <g transform="translate(474, 24)">
                  <rect x="0" y="0" width="166" height="54" rx="10" className="topo-firewall-box" />
                  <text x="83" y="18" textAnchor="middle" className="topo-firewall-title">
                    sly_data Zero-PII Firewall
                  </text>
                  <text x="83" y="33" textAnchor="middle" className="topo-firewall-allow">
                    Allow: {allowedSlyDisplay[0] || 'review_session_id'}
                  </text>
                  <text x="83" y="46" textAnchor="middle" className="topo-firewall-strip">
                    Strip: vault · ssn · aws_key
                  </text>
                </g>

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

          {/* 2-Column Row: Model & BYOK Router + Saved Compliance Briefs */}
          <div className="agentic-network-grid">
            <div className="panel-card">
              <div className="agentic-section-head">
                <div>
                  <h3>Model &amp; BYOK Router</h3>
                  <p>Caller-controlled inference. Peers never receive your API key.</p>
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
                        ? 'Google Gemini'
                        : preset.id === 'openai'
                          ? 'OpenAI'
                          : preset.id === 'openrouter'
                            ? 'OpenRouter'
                            : 'Ollama'}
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
                      placeholder={
                        routerUrlInput === 'browser://mock'
                          ? 'Not required in Mock mode'
                          : 'Enter BYOK API key'
                      }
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

            <div className="panel-card">
              <div className="agentic-section-head">
                <div>
                  <h3>Saved Compliance Briefs</h3>
                  <p>Redacted receipts stored locally in your browser.</p>
                </div>
                <span className="agentic-count-pill tabular">{briefs.length}</span>
              </div>

              {briefs.length === 0 ? (
                <div className="agentic-empty-briefs">
                  <p className="agentic-empty-note">
                    No compliance briefs saved yet. Run a check in <strong>Ask Agents</strong> and click{' '}
                    <strong>Save Brief</strong> to test write confirmation.
                  </p>
                </div>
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

          {/* Full Execution Trace */}
          <div className="panel-card">
            <div className="agentic-section-head">
              <div>
                <h3>Full Execution Trace</h3>
                <p>{traceEvents.length} recorded event(s)</p>
              </div>
              {traceEvents.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setTraceEvents([])}
                >
                  Clear Trace
                </button>
              )}
            </div>

            <div className="agentic-trace-list">
              {traceEvents.length === 0 ? (
                <p className="agentic-empty-note">
                  Run a prompt in <strong>Ask Agents</strong> or call a peer in{' '}
                  <strong>Connect Peer</strong> to inspect live <code>sly_data</code> boundaries and
                  router-locked calls.
                </p>
              ) : (
                traceEvents.map((ev) => <TraceEventCard key={ev.id} ev={ev} />)
              )}
            </div>
          </div>
        </div>
      )}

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
                        Shared: {k}
                      </span>
                    ))
                  ) : (
                    <span className="sly-pill is-neutral">Shared: none</span>
                  )}
                  {consentModal.strippedSlyKeys.map((k) => (
                    <span key={`c-strip-${k}`} className="sly-pill is-stripped">
                      Blocked: {k}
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
