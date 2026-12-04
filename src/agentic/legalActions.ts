import { analyzeDocumentHeuristically } from "../lib/analysisParser";
import { negotiateClauseTurn, type ModelFactory } from "../lib/hybridRouter";
import { redactSensitiveData } from "../lib/piiRedactor";
import type { RiskClause } from "../types/analysis";
import type { SiteActionDefinition } from "./actions";
import {
  filterConfig,
  validateManifest,
  validateNetwork,
  type AgentManifest,
  type NetworkConfig,
} from "./spec";

export const COMPLIANCE_BRIEF_STORAGE_KEY = "legalease-agentic-briefs-v1";
const MAX_STORED_BRIEFS = 25;

export interface ComplianceBriefRecord {
  id: string;
  requestId: string;
  target: string;
  verdict: "PASS" | "WARN" | "FAIL";
  summary: string;
  savedAt: string;
}

export interface LegalActionsOptions {
  fetchImpl?: typeof fetch;
  modelFactory?: ModelFactory;
  useLiveNegotiation?: boolean;
}

const memoryBriefStore: ComplianceBriefRecord[] = [];

export function readComplianceBriefs(): ComplianceBriefRecord[] {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(COMPLIANCE_BRIEF_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as ComplianceBriefRecord[]) : [];
    }
  } catch {
    // ignore storage errors
  }
  return [...memoryBriefStore];
}

function writeComplianceBriefs(briefs: ComplianceBriefRecord[]): void {
  const capped = briefs.slice(0, MAX_STORED_BRIEFS);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(COMPLIANCE_BRIEF_STORAGE_KEY, JSON.stringify(capped));
      return;
    }
  } catch {
    // ignore storage quota failures
  }
  memoryBriefStore.length = 0;
  memoryBriefStore.push(...capped);
}

function buildClauseFromText(
  redactedText: string,
  titleOverride?: string,
  severityOverride?: RiskClause["severity"]
): RiskClause {
  const heuristic = analyzeDocumentHeuristically(redactedText);
  if (heuristic.clauses.length > 0) {
    const first = heuristic.clauses[0];
    return {
      ...first,
      title: titleOverride?.trim() || first.title,
      severity: severityOverride || first.severity,
    };
  }
  return {
    id: "clause-inline-1",
    title: titleOverride?.trim() || "Submitted Contract Clause",
    category: "Commercial Terms",
    severity: severityOverride || "medium",
    excerpt: redactedText.slice(0, 240),
    rationale: "Clause submitted for targeted legal review and balanced drafting.",
    redlineProposal:
      "Clarify mutual obligations, cap liability proportionally, and specify written notice timelines.",
  };
}

export function createLegalEaseSiteActions(
  options: LegalActionsOptions = {}
): SiteActionDefinition[] {
  const fetchImpl = options.fetchImpl || ((...args) => fetch(...args));

  return [
    {
      name: "mask_pii",
      description:
        "Runs LegalEase's local deterministic PII & secret redactor on text and returns masked text, category counts, and vault token keys without exposing raw secret values.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 8000,
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            minLength: 1,
            maxLength: 50000,
            description: "Raw contract or policy text to redact locally.",
          },
          customTerms: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 120 },
            maxItems: 25,
            description: "Optional custom confidential terms to mask.",
          },
        },
        required: ["text"],
        additionalProperties: false,
      },
      execute(args) {
        const text = String(args.text || "");
        const customTerms = Array.isArray(args.customTerms)
          ? args.customTerms.map(String)
          : undefined;
        const result = redactSensitiveData(text, { customTerms });
        // NEVER return raw secret values (vault values or match.original).
        return {
          ok: true,
          redactedText: result.redactedText,
          totalMasked: result.totalMasked,
          countsByCategory: result.countsByCategory,
          vaultKeys: Object.keys(result.vault),
        };
      },
    },
    {
      name: "analyze_contract",
      description:
        "Redacts PII locally first, then runs LegalEase's deterministic heuristic clause risk analyzer to return overall risk posture, clause counts, and redline proposals.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 12000,
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            minLength: 1,
            maxLength: 50000,
            description: "Contract, MSA, NDA, or privacy policy text to analyze.",
          },
          customTerms: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 120 },
            maxItems: 25,
          },
        },
        required: ["text"],
        additionalProperties: false,
      },
      execute(args) {
        const text = String(args.text || "");
        const customTerms = Array.isArray(args.customTerms)
          ? args.customTerms.map(String)
          : undefined;
        const redaction = redactSensitiveData(text, { customTerms });
        const analysis = analyzeDocumentHeuristically(redaction.redactedText);
        const highRiskCount = analysis.clauses.filter(
          (c) => c.severity === "critical" || c.severity === "high"
        ).length;

        return {
          ok: true,
          totalMasked: redaction.totalMasked,
          documentType: analysis.documentType,
          overallRisk: analysis.riskPosture,
          riskScore: analysis.overallRiskScore,
          summary: analysis.executiveSummary,
          clauseCount: analysis.clauses.length,
          highRiskCount,
          complianceFlags: analysis.complianceFlags.slice(0, 12),
          crossClauseFindings: analysis.crossClauseFindings.map((f) => ({
            id: f.id,
            title: f.title,
            involvedClauses: f.involvedClauses,
            impact: f.impact,
            negotiationMove: f.negotiationMove,
          })),
          clauses: analysis.clauses.slice(0, 10).map((c) => ({
            id: c.id,
            title: c.title,
            category: c.category,
            severity: c.severity,
            excerpt: c.excerpt.slice(0, 220),
            rationale: c.rationale,
            redlineProposal: c.redlineProposal,
          })),
        };
      },
    },
    {
      name: "negotiate_clause",
      description:
        "Generates a PII-redacted redline counter-proposal and negotiation talking points for a specific contract clause via LegalEase's hybrid negotiation router.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 15000,
      inputSchema: {
        type: "object",
        properties: {
          clauseText: {
            type: "string",
            minLength: 5,
            maxLength: 12000,
            description: "Clause text to negotiate.",
          },
          objective: {
            type: "string",
            maxLength: 600,
            description: "Desired negotiation goal or fallback position.",
          },
          title: {
            type: "string",
            maxLength: 160,
          },
          severity: {
            type: "string",
            enum: ["critical", "high", "medium", "low"],
          },
        },
        required: ["clauseText"],
        additionalProperties: false,
      },
      async execute(args, { signal }) {
        const rawText = String(args.clauseText || "");
        const redaction = redactSensitiveData(rawText);
        const clause = buildClauseFromText(
          redaction.redactedText,
          typeof args.title === "string" ? args.title : undefined,
          typeof args.severity === "string"
            ? (args.severity as RiskClause["severity"])
            : undefined
        );
        const objective =
          typeof args.objective === "string" && args.objective.trim()
            ? args.objective.trim()
            : "Draft a balanced commercial counter-proposal with mutual liability caps and clear notice timelines.";

        const useLive = Boolean(options.useLiveNegotiation && options.modelFactory);
        if (!useLive) {
          const cleanExcerpt = clause.excerpt.replace(/\s+/g, " ").trim();
          const counterProposal = [
            `**Clause Reviewed:** ${clause.title} (${clause.category} · ${clause.severity.toUpperCase()})`,
            cleanExcerpt ? `> "${cleanExcerpt}"` : "",
            `**Why push back:** ${clause.rationale}`,
            `**Suggested safer wording:** ${clause.redlineProposal}`,
            `**Talking point to send:** "We're aligned on moving forward, but we need this section to be balanced and mutual—specifically: ${clause.redlineProposal}"`,
          ]
            .filter(Boolean)
            .join("\n\n");

          return {
            ok: true,
            mode: "negotiate",
            clauseTitle: clause.title,
            severity: clause.severity,
            totalMasked: redaction.totalMasked,
            counterProposal,
            baselineRedline: clause.redlineProposal,
            inferenceSource: "local_heuristic",
          };
        }

        const reply = await negotiateClauseTurn({
          clause,
          redactedDocumentContext: redaction.redactedText,
          isOnline: Boolean(options.useLiveNegotiation),
          chromeNanoAvailability: "unavailable",
          useSimulatedSandbox: false,
          modelFactory: options.modelFactory,
          userMessage: objective,
          signal,
        });

        return {
          ok: true,
          mode: "negotiate",
          clauseTitle: clause.title,
          severity: clause.severity,
          totalMasked: redaction.totalMasked,
          counterProposal: reply.text,
          baselineRedline: clause.redlineProposal,
          inferenceSource: reply.inferenceSource,
        };
      },
    },
    {
      name: "explain_clause",
      description:
        "Explains a contract clause in plain English using PII-redacted text via LegalEase's hybrid negotiation router.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 15000,
      inputSchema: {
        type: "object",
        properties: {
          clauseText: {
            type: "string",
            minLength: 5,
            maxLength: 12000,
            description: "Clause text to explain in plain English.",
          },
          title: {
            type: "string",
            maxLength: 160,
          },
        },
        required: ["clauseText"],
        additionalProperties: false,
      },
      async execute(args, { signal }) {
        const rawText = String(args.clauseText || "");
        const redaction = redactSensitiveData(rawText);
        const clause = buildClauseFromText(
          redaction.redactedText,
          typeof args.title === "string" ? args.title : undefined
        );

        const useLive = Boolean(options.useLiveNegotiation && options.modelFactory);
        if (!useLive) {
          const cleanExcerpt = clause.excerpt.replace(/\s+/g, " ").trim();
          const explanation = [
            `**${clause.title}** (${clause.category} · ${clause.severity.toUpperCase()} Risk)`,
            cleanExcerpt ? `> "${cleanExcerpt}"` : "",
            `**What this means in plain English:** ${clause.rationale}`,
            `**What to ask for before signing:** ${clause.redlineProposal}`,
          ]
            .filter(Boolean)
            .join("\n\n");

          return {
            ok: true,
            mode: "explain",
            clauseTitle: clause.title,
            severity: clause.severity,
            totalMasked: redaction.totalMasked,
            explanation,
            inferenceSource: "local_heuristic",
          };
        }

        const reply = await negotiateClauseTurn({
          clause,
          redactedDocumentContext: redaction.redactedText,
          isOnline: Boolean(options.useLiveNegotiation),
          chromeNanoAvailability: "unavailable",
          useSimulatedSandbox: false,
          modelFactory: options.modelFactory,
          userMessage:
            "Explain this clause in plain English, highlighting practical business impact and what to watch out for before signing.",
          signal,
        });

        return {
          ok: true,
          mode: "explain",
          clauseTitle: clause.title,
          severity: clause.severity,
          totalMasked: redaction.totalMasked,
          explanation: reply.text,
          inferenceSource: reply.inferenceSource,
        };
      },
    },
    {
      name: "inspect_agentic_site",
      description:
        "Fetches a target site's agent-manifest.json, resolved .network.json, CORS headers, and .well-known/agent-card.json and runs real Open Agentic Web MVP Profile 0.3 conformance validation.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 12000,
      inputSchema: {
        type: "object",
        properties: {
          siteUrl: {
            type: "string",
            minLength: 8,
            maxLength: 500,
            description: "Target site base URL or direct agent-manifest.json URL.",
          },
        },
        required: ["siteUrl"],
        additionalProperties: false,
      },
      async execute(args, { signal }) {
        const clean = String(args.siteUrl || "")
          .trim()
          .replace(/\/agent-manifest\.json$/i, "")
          .replace(/\/$/, "");
        const manifestUrl = `${clean}/agent-manifest.json`;
        const checks: Array<{ name: string; passed: boolean; detail: string }> = [];
        const errors: string[] = [];
        const warnings: string[] = [];

        let manifestResp: Response;
        try {
          manifestResp = await fetchImpl(manifestUrl, {
            signal,
            cache: "no-store",
            credentials: "omit",
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Manifest fetch failed: ${msg}`);
          checks.push({ name: "manifest_fetch", passed: false, detail: msg });
          return {
            ok: false,
            siteUrl: clean,
            manifestUrl,
            conforming: false,
            errors,
            warnings,
            checks,
          };
        }

        const corsAllowOrigin = manifestResp.headers?.get?.("access-control-allow-origin") || "";
        checks.push({
          name: "cors_headers",
          passed: Boolean(corsAllowOrigin),
          detail: corsAllowOrigin
            ? `Access-Control-Allow-Origin: ${corsAllowOrigin}`
            : "Access-Control-Allow-Origin header not present on response",
        });

        if (!manifestResp.ok) {
          const msg = `Manifest fetch returned HTTP ${manifestResp.status}.`;
          errors.push(msg);
          checks.push({ name: "manifest_fetch", passed: false, detail: msg });
          return {
            ok: false,
            siteUrl: clean,
            manifestUrl,
            conforming: false,
            corsAllowOrigin,
            errors,
            warnings,
            checks,
          };
        }

        let manifest: AgentManifest;
        try {
          manifest = (await manifestResp.json()) as AgentManifest;
        } catch {
          const msg = "Manifest response is not valid JSON.";
          errors.push(msg);
          checks.push({ name: "manifest_json", passed: false, detail: msg });
          return {
            ok: false,
            siteUrl: clean,
            manifestUrl,
            conforming: false,
            corsAllowOrigin,
            errors,
            warnings,
            checks,
          };
        }

        const manifestResult = validateManifest(manifest);
        errors.push(...manifestResult.errors);
        warnings.push(...manifestResult.warnings);
        checks.push({
          name: "manifest_schema",
          passed: manifestResult.valid,
          detail: manifestResult.valid
            ? `Valid manifest (${manifest.networks.length} network(s))`
            : manifestResult.errors.join("; "),
        });

        const primary = Array.isArray(manifest.networks) ? manifest.networks[0] : null;
        let agentCount = 0;
        let frontMan: string | null = primary?.front_man || null;

        if (primary?.hocon) {
          const netUrl = /^https?:\/\//i.test(primary.hocon)
            ? primary.hocon
            : `${clean}/${primary.hocon.replace(/^\.\//, "").replace(/^\//, "")}`;
          try {
            const netResp = await fetchImpl(netUrl, {
              signal,
              cache: "no-store",
              credentials: "omit",
            });
            if (!netResp.ok) {
              const msg = `Network fetch returned HTTP ${netResp.status} at ${netUrl}.`;
              errors.push(msg);
              checks.push({ name: "network_schema", passed: false, detail: msg });
            } else {
              const rawNet = (await netResp.json()) as NetworkConfig;
              const filtered = filterConfig(rawNet);
              const netResult = validateNetwork(filtered);
              agentCount = Array.isArray(filtered.tools) ? filtered.tools.length : 0;
              frontMan = netResult.frontMan;
              errors.push(...netResult.errors);
              warnings.push(...netResult.warnings);
              if (primary.front_man && netResult.frontMan && primary.front_man !== netResult.frontMan) {
                errors.push(
                  `Manifest front_man '${primary.front_man}' does not match network front agent '${netResult.frontMan}'.`
                );
              }
              checks.push({
                name: "network_schema",
                passed:
                  netResult.valid &&
                  (!primary.front_man || primary.front_man === netResult.frontMan),
                detail: netResult.valid
                  ? `Valid network (${agentCount} agents, front_man=${netResult.frontMan})`
                  : netResult.errors.join("; "),
              });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`Network fetch failed: ${msg}`);
            checks.push({ name: "network_schema", passed: false, detail: msg });
          }
        } else {
          const msg = "Primary network entry is missing 'hocon' path.";
          errors.push(msg);
          checks.push({ name: "network_schema", passed: false, detail: msg });
        }

        // Probe .well-known/agent-card.json (optional discovery enhancement)
        let hasAgentCard = false;
        try {
          const cardResp = await fetchImpl(`${clean}/.well-known/agent-card.json`, {
            signal,
            cache: "no-store",
            credentials: "omit",
          });
          hasAgentCard = Boolean(cardResp.ok);
        } catch {
          hasAgentCard = false;
        }
        checks.push({
          name: "agent_card",
          passed: hasAgentCard,
          detail: hasAgentCard
            ? "Found /.well-known/agent-card.json"
            : "/.well-known/agent-card.json not available",
        });

        const conforming = errors.length === 0;
        return {
          ok: true,
          siteUrl: clean,
          manifestUrl,
          conforming,
          brand: String(manifest.brand || "Unknown"),
          primaryNetwork: primary?.name || null,
          frontMan,
          agentCount,
          corsAllowOrigin,
          hasAgentCard,
          errors,
          warnings,
          checks,
        };
      },
    },
    {
      name: "save_compliance_brief",
      description:
        "Persists a redacted-only compliance brief receipt into origin-scoped browser storage (max 25 briefs). Requires explicit user confirmation.",
      effect: "write",
      availability: "local-only",
      callerOrigins: [],
      timeoutMs: 5000,
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", minLength: 1, maxLength: 300 },
          verdict: { type: "string", enum: ["PASS", "WARN", "FAIL"] },
          summary: { type: "string", minLength: 5, maxLength: 2000 },
        },
        required: ["target", "verdict", "summary"],
        additionalProperties: false,
      },
      execute(args, { requestId }) {
        const current = readComplianceBriefs();
        const existing = current.find((item) => item.requestId === requestId);
        if (existing) {
          return {
            ok: true,
            saved: true,
            idempotentReplay: true,
            briefId: existing.id,
            verdict: existing.verdict,
            totalStored: current.length,
          };
        }
        // Always redact target & summary before writing to storage so raw PII is never persisted.
        const safeTarget = redactSensitiveData(String(args.target)).redactedText;
        const safeSummary = redactSensitiveData(String(args.summary)).redactedText;
        const entry: ComplianceBriefRecord = {
          id: `brief_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          requestId,
          target: safeTarget,
          verdict: args.verdict as "PASS" | "WARN" | "FAIL",
          summary: safeSummary,
          savedAt: new Date().toISOString(),
        };
        const updated = [entry, ...current].slice(0, MAX_STORED_BRIEFS);
        writeComplianceBriefs(updated);
        return {
          ok: true,
          saved: true,
          briefId: entry.id,
          verdict: entry.verdict,
          savedAt: entry.savedAt,
          totalStored: updated.length,
        };
      },
    },
  ];
}
