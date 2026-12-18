import { redactSecretFromString, routerRequiresKey } from "./byok";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCallRequest[];
}

export interface ToolCallRequest {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmCompletionInput {
  agentName: string;
  model: string;
  messages: ChatMessage[];
  tools: ToolSchema[];
  signal?: AbortSignal;
}

export interface LlmCompletionResult {
  content: string;
  toolCalls: ToolCallRequest[];
  modelUsed: string;
  routerUsed: string;
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function unwrapReceipt(raw: string): {
  status: string;
  error?: string;
  payload: Record<string, unknown> | null;
} {
  const parsed = tryParseJson(raw);
  if (!parsed) {
    return { status: "text", payload: null };
  }
  if (typeof parsed.status === "string" && ("action" in parsed || "requestId" in parsed)) {
    const resultObj =
      parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
        ? (parsed.result as Record<string, unknown>)
        : null;
    return {
      status: parsed.status,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
      payload: resultObj,
    };
  }
  return {
    status: parsed.ok === false ? "error" : "succeeded",
    error: typeof parsed.error === "string" ? parsed.error : undefined,
    payload: parsed,
  };
}

function extractEmbeddedPayload(content: string): Record<string, unknown> | null {
  const direct = tryParseJson(content);
  if (direct) return direct;
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return tryParseJson(content.slice(start, end + 1));
  }
  return null;
}

function parseRetryDelayMs(response: Response, errorText: string): number {
  const retryAfter = response.headers?.get?.("Retry-After");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(15000, Math.max(0, Math.ceil(seconds * 1000)));
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      return Math.min(15000, Math.max(0, dateMs - Date.now()));
    }
  }
  const match = errorText.match(/try again in ([0-9.]+)s/i);
  if (match) {
    const seconds = Number(match[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(15000, Math.max(0, Math.ceil(seconds * 1000)));
    }
  }
  return 3000;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class LlmClient {
  readonly baseUrl: string;
  readonly mock: boolean;
  readonly publisherFunded: boolean;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    baseUrl: string;
    apiKey?: string;
    mock?: boolean;
    publisherFunded?: boolean;
    fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = String(options.baseUrl || "browser://mock").replace(/\/$/, "");
    this.mock = Boolean(options.mock) || this.baseUrl === "browser://mock";
    this.publisherFunded = Boolean(options.publisherFunded);
    this.apiKey = this.publisherFunded ? "" : String(options.apiKey || "");
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
  }

  async complete(input: LlmCompletionInput): Promise<LlmCompletionResult> {
    if (this.mock) {
      return this.completeMock(input);
    }

    if (routerRequiresKey(this.baseUrl) && !this.apiKey) {
      throw new Error(
        `Missing API key for router '${this.baseUrl}'. Enter a BYOK key or switch to Deterministic Browser Mock.`
      );
    }

    const endpoint = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages.map((m) => {
        const msg: Record<string, unknown> = {
          role: m.role,
          content: m.content,
        };
        if (m.name) msg.name = m.name;
        if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
        if (m.tool_calls && m.tool_calls.length > 0) msg.tool_calls = m.tool_calls;
        return msg;
      }),
      temperature: 0.2,
    };
    if (input.tools.length > 0) {
      body.tools = input.tools;
      body.tool_choice = "auto";
    }

    let response!: Response;
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: input.signal,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          redactSecretFromString(`LLM network error calling ${endpoint}: ${msg}`, this.apiKey)
        );
      }

      if (response.status === 429 && attempt < 2) {
        const text = await response.text().catch(() => "");
        const delayMs = parseRetryDelayMs(response, text);
        await sleepWithAbort(delayMs, input.signal);
        continue;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(
          redactSecretFromString(
            `LLM HTTP ${response.status} from ${this.baseUrl}: ${text.slice(0, 280)}`,
            this.apiKey
          )
        );
      }
      break;
    }

    const data = (await response.json()) as {
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: ToolCallRequest[];
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    return {
      content: String(msg?.content || ""),
      toolCalls: Array.isArray(msg?.tool_calls) ? msg.tool_calls : [],
      modelUsed: data.model || input.model,
      routerUsed: this.baseUrl,
    };
  }

  private completeMock(input: LlmCompletionInput): LlmCompletionResult {
    const toolNames = new Set(input.tools.map((t) => t.function.name));
    const calledTools = new Set(
      input.messages
        .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
        .flatMap((m) => m.tool_calls!.map((c) => c.function.name))
    );
    const toolResults = input.messages.filter((m) => m.role === "tool");
    const lastUser =
      [...input.messages].reverse().find((m) => m.role === "user")?.content || "";
    const lower = lastUser.toLowerCase();

    const makeCall = (name: string, args: Record<string, unknown>): LlmCompletionResult => ({
      content: "",
      toolCalls: [
        {
          id: `mock_call_${name}_${calledTools.size + 1}`,
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(args),
          },
        },
      ],
      modelUsed: "legalease-mock-v1",
      routerUsed: "browser://mock",
    });

    const finalize = (content: string): LlmCompletionResult => ({
      content,
      toolCalls: [],
      modelUsed: "legalease-mock-v1",
      routerUsed: "browser://mock",
    });

    if (input.agentName === "legal_concierge") {
      const urlMatch = lastUser.match(/https?:\/\/[^\s"'<>]+/i);
      const priorContext = extractPriorAuditContext(input.messages, lastUser);
      const isFreshContract = looksLikeContractPayload(lastUser);

      const wantsSave =
        /\b(save|persist)\b/i.test(lastUser) &&
        (/\b(brief|report|audit|summary)\b/i.test(lastUser) || lower.includes("save"));

      const isFollowUpSaveOnly =
        wantsSave &&
        !isFreshContract &&
        lastUser.length < 220 &&
        Boolean(priorContext.priorAuditReport) &&
        !urlMatch;

      if (
        isFollowUpSaveOnly &&
        toolNames.has("website_save_compliance_brief") &&
        !calledTools.has("website_save_compliance_brief")
      ) {
        const extracted = extractBriefFromPriorReport(priorContext.priorAuditReport || "");
        return makeCall("website_save_compliance_brief", extracted);
      }

      const isFollowUpQuestion =
        Boolean(priorContext.priorContractText || priorContext.priorAuditReport) &&
        !isFreshContract &&
        !urlMatch &&
        lastUser.length < 260 &&
        (/\b(why|explain|what does|what is|how should|how do|section|clause|risky|rewrite|negotiate|redline|safer|fix|biggest|worst|mean|impact|change|counter)\b/i.test(
          lastUser
        ) ||
          lastUser.trim().endsWith("?"));

      if (
        isFollowUpQuestion &&
        toolNames.has("redline_negotiator") &&
        !calledTools.has("redline_negotiator")
      ) {
        const wantsRewrite = /\b(rewrite|negotiate|redline|safer|counter|draft|fix|reword|propose)\b/i.test(
          lastUser
        );
        const targetClause = selectRelevantClauseFromContext(
          lastUser,
          priorContext.priorContractText || "",
          priorContext.priorAuditReport || ""
        );
        return makeCall("redline_negotiator", {
          clauseText: targetClause,
          mode: wantsRewrite ? "negotiate" : "explain",
        });
      }

      const wantsConformance =
        lower.includes("conformance") ||
        lower.includes("manifest") ||
        lower.includes("mvp 0.3") ||
        lower.includes("mvp profile") ||
        lower.includes("agentic site") ||
        Boolean(urlMatch);

      const wantsPeer =
        lower.includes("peer") ||
        lower.includes("compliance_verifier") ||
        lower.includes("sly_data") ||
        lower.includes("verifier");

      const wantsPii =
        lower.includes("pii") ||
        lower.includes("redact") ||
        lower.includes("mask") ||
        /\b\d{3}-\d{2}-\d{4}\b/.test(lastUser) ||
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(lastUser) ||
        /\bsk-[A-Za-z0-9_-]{16,}\b/.test(lastUser);

      const wantsExplain =
        (lower.includes("explain") || lower.includes("plain english")) &&
        !lower.includes("negotiate") &&
        !lower.includes("redline") &&
        !lower.includes("rewrite");

      const wantsNegotiate =
        lower.includes("negotiate") ||
        lower.includes("redline") ||
        lower.includes("counter-proposal") ||
        lower.includes("counterproposal") ||
        lower.includes("rewrite") ||
        wantsExplain;

      const wantsAnalysis =
        !isFollowUpQuestion &&
        (lower.includes("analyze") ||
          lower.includes("audit") ||
          isFreshContract ||
          (!wantsNegotiate &&
            (lower.includes("contract") ||
              lower.includes("clause") ||
              lower.includes("risk") ||
              lower.includes("indemn") ||
              lower.includes("liability") ||
              lower.includes("auto-renew") ||
              lower.includes("arbitration") ||
              lower.includes("train") ||
              lower.includes("nda") ||
              lower.includes("msa") ||
              lower.includes("agreement"))));

      if (
        wantsPii &&
        toolNames.has("pii_vault_guardian") &&
        !calledTools.has("pii_vault_guardian")
      ) {
        return makeCall("pii_vault_guardian", { text: lastUser });
      }

      if (
        wantsAnalysis &&
        toolNames.has("clause_risk_analyst") &&
        !calledTools.has("clause_risk_analyst")
      ) {
        return makeCall("clause_risk_analyst", { text: lastUser });
      }

      if (
        wantsNegotiate &&
        toolNames.has("redline_negotiator") &&
        !calledTools.has("redline_negotiator")
      ) {
        return makeCall("redline_negotiator", {
          clauseText: lastUser,
          mode: wantsExplain ? "explain" : "negotiate",
        });
      }

      if (
        wantsConformance &&
        toolNames.has("spec_conformance_auditor") &&
        !calledTools.has("spec_conformance_auditor")
      ) {
        const target =
          urlMatch?.[0] ||
          (typeof location !== "undefined" ? location.origin : "http://127.0.0.1:5173");
        return makeCall("spec_conformance_auditor", { target_url: target });
      }

      const peerToolName = [...toolNames].find(
        (name) =>
          ![
            "pii_vault_guardian",
            "clause_risk_analyst",
            "redline_negotiator",
            "spec_conformance_auditor",
          ].includes(name) && !name.startsWith("website_")
      );
      if (wantsPeer && peerToolName && !calledTools.has(peerToolName)) {
        return makeCall(peerToolName, {
          request: `Verify compliance posture and sly_data isolation for: ${lastUser.slice(0, 90)}`,
        });
      }

      if (
        wantsSave &&
        toolNames.has("website_save_compliance_brief") &&
        !calledTools.has("website_save_compliance_brief")
      ) {
        const { verdict, summary } = computeBriefVerdictFromToolResults(toolResults);
        return makeCall("website_save_compliance_brief", {
          target: urlMatch?.[0] || "legalease_contract_review",
          verdict,
          summary,
        });
      }

      if (toolResults.length === 0) {
        return finalize(
          "LegalEase Agentic Node is ready. Provide contract text to mask PII and analyze clause risks, ask to negotiate/explain a clause, inspect an Open Agentic Web site URL for MVP Profile 0.3 conformance, or run peer compliance verification."
        );
      }

      return finalize(formatLegalConciergeReport(toolResults));
    }

    if (input.agentName === "pii_vault_guardian") {
      if (toolNames.has("website_mask_pii") && !calledTools.has("website_mask_pii")) {
        const parsed = tryParseJson(lastUser);
        const text = typeof parsed?.text === "string" ? parsed.text : lastUser;
        return makeCall("website_mask_pii", { text });
      }
      const receipt = unwrapReceipt(toolResults[0]?.content || "{}");
      if (receipt.status !== "succeeded" || !receipt.payload || receipt.payload.ok === false) {
        return finalize(
          JSON.stringify({
            tool: "mask_pii",
            ok: false,
            error: receipt.error || String(receipt.payload?.error || "PII redaction failed."),
          })
        );
      }
      return finalize(JSON.stringify({ tool: "mask_pii", ...receipt.payload }));
    }

    if (input.agentName === "clause_risk_analyst") {
      if (
        toolNames.has("website_analyze_contract") &&
        !calledTools.has("website_analyze_contract")
      ) {
        const parsed = tryParseJson(lastUser);
        const text = typeof parsed?.text === "string" ? parsed.text : lastUser;
        return makeCall("website_analyze_contract", { text });
      }
      const receipt = unwrapReceipt(toolResults[0]?.content || "{}");
      if (receipt.status !== "succeeded" || !receipt.payload || receipt.payload.ok === false) {
        return finalize(
          JSON.stringify({
            tool: "analyze_contract",
            ok: false,
            error:
              receipt.error || String(receipt.payload?.error || "Contract analysis failed."),
          })
        );
      }
      return finalize(JSON.stringify({ tool: "analyze_contract", ...receipt.payload }));
    }

    if (input.agentName === "redline_negotiator") {
      const parsed = tryParseJson(lastUser);
      const mode = parsed?.mode === "explain" ? "explain" : "negotiate";
      const clauseText =
        typeof parsed?.clauseText === "string" ? parsed.clauseText : lastUser;

      if (
        mode === "explain" &&
        toolNames.has("website_explain_clause") &&
        !calledTools.has("website_explain_clause")
      ) {
        return makeCall("website_explain_clause", { clauseText });
      }
      if (
        toolNames.has("website_negotiate_clause") &&
        !calledTools.has("website_negotiate_clause")
      ) {
        return makeCall("website_negotiate_clause", {
          clauseText,
          objective: "Propose a balanced, mutual commercial redline.",
        });
      }
      const receipt = unwrapReceipt(toolResults[0]?.content || "{}");
      if (receipt.status !== "succeeded" || !receipt.payload || receipt.payload.ok === false) {
        return finalize(
          JSON.stringify({
            tool: mode === "explain" ? "explain_clause" : "negotiate_clause",
            ok: false,
            error: receipt.error || String(receipt.payload?.error || "Negotiation failed."),
          })
        );
      }
      return finalize(
        JSON.stringify({
          tool: mode === "explain" ? "explain_clause" : "negotiate_clause",
          ...receipt.payload,
        })
      );
    }

    if (input.agentName === "spec_conformance_auditor") {
      if (
        toolNames.has("website_inspect_agentic_site") &&
        !calledTools.has("website_inspect_agentic_site")
      ) {
        const parsed = tryParseJson(lastUser);
        let targetUrl =
          typeof parsed?.target_url === "string"
            ? parsed.target_url
            : typeof location !== "undefined"
              ? location.origin
              : "http://127.0.0.1:5173";
        if (!parsed?.target_url) {
          const m = lastUser.match(/https?:\/\/[^\s"']+/i);
          if (m) targetUrl = m[0];
        }
        return makeCall("website_inspect_agentic_site", { siteUrl: targetUrl });
      }
      const receipt = unwrapReceipt(toolResults[0]?.content || "{}");
      if (receipt.status !== "succeeded" || !receipt.payload) {
        return finalize(
          JSON.stringify({
            tool: "inspect_agentic_site",
            ok: false,
            conforming: false,
            errors: [receipt.error || "Site conformance inspection failed."],
          })
        );
      }
      return finalize(JSON.stringify({ tool: "inspect_agentic_site", ...receipt.payload }));
    }

    if (
      input.agentName === "verifier_front" &&
      toolNames.has("policy_checker") &&
      !calledTools.has("policy_checker")
    ) {
      return makeCall("policy_checker", { subject: lastUser.slice(0, 120) });
    }

    return finalize(
      `Peer agent '${input.agentName}' completed compliance verification inside caller browser on router '${this.baseUrl}'. Evidence: ${
        toolResults.map((r) => r.content).join(" | ") || lastUser.slice(0, 140)
      }`
    );
  }
}

function computeBriefVerdictFromToolResults(toolResults: ChatMessage[]): {
  verdict: "PASS" | "WARN" | "FAIL";
  summary: string;
} {
  let hasError = false;
  let hasCriticalOrNonConforming = false;
  let hasElevatedOrHigh = false;
  const parts: string[] = [];

  for (const r of toolResults) {
    const parsed = extractEmbeddedPayload(r.content);
    if (!parsed) {
      if (/error|failed|declined|blocked/i.test(r.content)) {
        hasError = true;
      }
      continue;
    }
    if (parsed.ok === false || parsed.status === "unknown" || parsed.status === "error") {
      hasError = true;
      parts.push(`${r.name || "tool"}: ERROR (${String(parsed.error || "failed")})`);
      continue;
    }
    if (parsed.tool === "analyze_contract" || "overallRisk" in parsed) {
      const risk = String(parsed.overallRisk || "Unknown");
      const count = Number(parsed.clauseCount ?? 0);
      const high = Number(parsed.highRiskCount ?? 0);
      if (risk === "Critical" || high >= 2) hasCriticalOrNonConforming = true;
      else if (risk === "Elevated" || risk === "Moderate" || high >= 1) hasElevatedOrHigh = true;
      parts.push(`Risk=${risk} (${count} clauses, ${high} high/critical)`);
    } else if (parsed.tool === "inspect_agentic_site" || "conforming" in parsed) {
      const conf = Boolean(parsed.conforming);
      if (!conf) hasCriticalOrNonConforming = true;
      parts.push(`Conformance=${conf ? "CONFORMING" : "NON-CONFORMING"}`);
    } else if (parsed.tool === "mask_pii" || "totalMasked" in parsed) {
      parts.push(`PII Masked=${Number(parsed.totalMasked ?? 0)}`);
    }
  }

  const verdict: "PASS" | "WARN" | "FAIL" =
    hasError || hasCriticalOrNonConforming
      ? "FAIL"
      : hasElevatedOrHigh
        ? "WARN"
        : "PASS";
  const summary =
    parts.length > 0
      ? `LegalEase Agentic Review: ${parts.join("; ")}.`
      : "LegalEase Agentic Review completed with no tool findings.";
  return { verdict, summary };
}

function formatLegalConciergeReport(toolResults: ChatMessage[]): string {
  const sections: string[] = [];
  const tableRows: string[] = [];

  for (const r of toolResults) {
    const toolLabel = r.name || "tool";
    const parsed = extractEmbeddedPayload(r.content);

    if (!parsed) {
      const isFailure = /error|failed|declined|blocked/i.test(r.content);
      tableRows.push(
        `| ${toolLabel} | ${isFailure ? "FAIL" : "INFO"} | ${r.content.slice(0, 140).replace(/[\r\n|]+/g, " ")} |`
      );
      sections.push(`#### ${toolLabel}\n\n${r.content}`);
      continue;
    }

    // Check receipt wrapper (e.g., direct website_save_compliance_brief call)
    if (typeof parsed.status === "string" && "requestId" in parsed) {
      if (parsed.status === "succeeded") {
        const res = (parsed.result || {}) as Record<string, unknown>;
        tableRows.push(
          `| ${toolLabel} | SAVED | Brief \`${String(res.briefId || "saved")}\` persisted locally |`
        );
        sections.push(
          `#### Compliance Brief Saved\n\n- **Brief ID:** \`${String(res.briefId || "n/a")}\`\n- **Verdict:** ${String(res.verdict || "n/a")}\n- **Stored Count:** ${String(res.totalStored ?? 1)}`
        );
      } else {
        tableRows.push(
          `| ${toolLabel} | ${String(parsed.status).toUpperCase()} | ${String(parsed.error || "Action did not complete").replace(/\|/g, "/")} |`
        );
        sections.push(
          `#### ${toolLabel} (${String(parsed.status).toUpperCase()})\n\n- **Reason:** ${String(parsed.error || "Action did not succeed.")}`
        );
      }
      continue;
    }

    if (parsed.ok === false) {
      const errMsg = String(
        parsed.error ||
          (Array.isArray(parsed.errors) ? parsed.errors.join("; ") : "Tool execution failed.")
      );
      tableRows.push(`| ${toolLabel} | FAIL | ${errMsg.slice(0, 140).replace(/\|/g, "/")} |`);
      sections.push(`#### ${toolLabel} — Error\n\n- **Error:** ${errMsg}`);
      continue;
    }

    if (parsed.tool === "mask_pii" || ("redactedText" in parsed && "vaultKeys" in parsed)) {
      const totalMasked = Number(parsed.totalMasked ?? 0);
      const vaultKeys = Array.isArray(parsed.vaultKeys) ? parsed.vaultKeys : [];
      tableRows.push(
        `| PII Vault Redaction | ${totalMasked > 0 ? "REDACTED" : "CLEAN"} | ${totalMasked} sensitive item(s) masked (${vaultKeys.length} unique tokens) |`
      );
      sections.push(
        `#### PII Vault Guardian\n\n- **Total Masked:** ${totalMasked}\n- **Vault Tokens:** ${vaultKeys.length > 0 ? vaultKeys.map((k) => `\`${String(k)}\``).join(", ") : "None"}\n- **Redacted Preview:** ${truncateAtWordBoundary(String(parsed.redactedText || ""), 240)}`
      );
      continue;
    }

    if (parsed.tool === "analyze_contract" || "overallRisk" in parsed) {
      const risk = String(parsed.overallRisk || "Unknown");
      const score = Number(parsed.riskScore ?? 0);
      const clauseCount = Number(parsed.clauseCount ?? 0);
      const highRiskCount = Number(parsed.highRiskCount ?? 0);
      const statusBadge =
        risk === "Critical"
          ? "CRITICAL RISK"
          : risk === "Elevated" || highRiskCount > 0
            ? "HIGH RISK"
            : risk === "Moderate"
              ? "MODERATE RISK"
              : "LOW RISK";

      tableRows.push(
        `| Contract Risk Analysis | ${statusBadge} | Score ${score}/100, ${clauseCount} clause(s) flagged (${highRiskCount} high/critical), ${Number(parsed.totalMasked ?? 0)} PII masked |`
      );

      const clauses = Array.isArray(parsed.clauses)
        ? (parsed.clauses as Array<Record<string, unknown>>)
        : [];
      const clauseLines = clauses
        .slice(0, 6)
        .map(
          (c) =>
            `- **[${String(c.severity || "medium").toUpperCase()}] ${String(c.title || "Clause")}** (${String(c.category || "General")}): ${String(c.rationale || "")} *Redline:* ${String(c.redlineProposal || "")}`
        );

      const crossFindings = Array.isArray(parsed.crossClauseFindings)
        ? (parsed.crossClauseFindings as Array<Record<string, unknown>>)
        : [];
      const crossLines = crossFindings.map(
        (f) =>
          `- **${String(f.title || "Compound Risk")}:** ${String(f.impact || "")}${
            f.negotiationMove ? ` *Fix:* ${String(f.negotiationMove)}` : ""
          }`
      );

      sections.push(
        `#### Clause Risk Analysis (${risk} — ${score}/100)\n\n${String(parsed.summary || "")}\n\n${
          clauseLines.length > 0 ? clauseLines.join("\n") : "- No high-risk clauses detected."
        }${crossLines.length > 0 ? `\n\n**Cross-Clause Compound Risks:**\n${crossLines.join("\n")}` : ""}`
      );
      continue;
    }

    if (parsed.tool === "inspect_agentic_site" || "conforming" in parsed) {
      const conforming = Boolean(parsed.conforming);
      const errs = Array.isArray(parsed.errors) ? parsed.errors.map(String) : [];
      const checks = Array.isArray(parsed.checks)
        ? (parsed.checks as Array<Record<string, unknown>>)
        : [];
      tableRows.push(
        `| MVP 0.3 Conformance | ${conforming ? "CONFORMING" : "FAIL"} | ${
          conforming
            ? `Brand: ${String(parsed.brand || "Unknown")}, Network: ${String(parsed.primaryNetwork || "n/a")}, Agents: ${String(parsed.agentCount ?? 0)}`
            : `Errors: ${errs.join("; ").slice(0, 120).replace(/\|/g, "/")}`
        } |`
      );
      const checkLines = checks.map(
        (ch) =>
          `- **${ch.passed ? "PASS" : "FAIL"}** ${String(ch.name || "check")}: ${String(ch.detail || "")}`
      );
      sections.push(
        `#### Open Agentic Web MVP 0.3 Conformance (${conforming ? "CONFORMING" : "NON-CONFORMING"})\n\n- **Manifest URL:** ${String(parsed.manifestUrl || "n/a")}\n- **CORS Header:** \`${String(parsed.corsAllowOrigin || "missing")}\`\n- **Agent Card:** ${parsed.hasAgentCard ? "Present" : "Not found"}\n${
          checkLines.length > 0 ? `\n${checkLines.join("\n")}` : ""
        }${errs.length > 0 ? `\n\n**Errors:**\n${errs.map((e) => `- ${e}`).join("\n")}` : ""}`
      );
      continue;
    }

    if (parsed.tool === "negotiate_clause" || parsed.tool === "explain_clause") {
      const isExplain = parsed.tool === "explain_clause";
      const bodyText = String(
        isExplain ? parsed.explanation || "" : parsed.counterProposal || ""
      );
      tableRows.push(
        `| ${isExplain ? "Plain-English Explanation" : "Clause Redline"} | READY | ${String(parsed.clauseTitle || "Clause")} (${String(parsed.severity || "medium").toUpperCase()}) |`
      );
      sections.push(
        `#### ${isExplain ? "Plain-English Clause Explanation" : "Redline Counter-Proposal"}\n\n${bodyText}`
      );
      continue;
    }

    tableRows.push(
      `| ${toolLabel} | OK | ${JSON.stringify(parsed).slice(0, 120).replace(/\|/g, "/")} |`
    );
    sections.push(`#### ${toolLabel}\n\n\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``);
  }

  if (toolResults.length === 1) {
    const onlyParsed = extractEmbeddedPayload(toolResults[0].content);
    if (onlyParsed?.tool === "explain_clause") {
      return sections.join("\n\n");
    }
    if (onlyParsed?.tool === "negotiate_clause") {
      return sections.join("\n\n");
    }
    if (typeof onlyParsed?.status === "string" && "requestId" in onlyParsed) {
      return sections.join("\n\n");
    }
  }

  const summaryTable =
    tableRows.length > 0
      ? `| Check | Verdict | Evidence |\n|---|---|---|\n${tableRows.join("\n")}`
      : "";

  return [
    "### LegalEase Agentic Review Report",
    summaryTable,
    ...sections,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function truncateAtWordBoundary(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-]+$/, "").trim()}…`;
}

function looksLikeContractPayload(text: string): boolean {
  if (text.length >= 260) return true;
  const sectionMatches = text.match(/\bsection\s+\d+(?:\.\d+)?/gi) || [];
  if (sectionMatches.length >= 2) return true;
  if (/\b(shall indemnify|grants vendor|automatically renew|aggregate liability|binding arbitration)\b/i.test(text) && text.length >= 90) {
    return true;
  }
  return false;
}

function extractPriorAuditContext(
  messages: ChatMessage[],
  currentUserText: string
): { priorContractText: string; priorAuditReport: string } {
  let priorContractText = "";
  let priorAuditReport = "";
  let skippedCurrentUser = false;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === "user") {
      if (!skippedCurrentUser && msg.content === currentUserText) {
        skippedCurrentUser = true;
        continue;
      }
      if (!priorContractText && looksLikeContractPayload(msg.content)) {
        priorContractText = msg.content;
      }
    } else if (msg.role === "assistant" && msg.content) {
      if (
        !priorAuditReport &&
        (msg.content.includes("Clause Risk Analysis") ||
          msg.content.includes("Contract Risk Analysis"))
      ) {
        priorAuditReport = msg.content;
      }
    }
    if (priorContractText && priorAuditReport) break;
  }

  return { priorContractText, priorAuditReport };
}

function selectRelevantClauseFromContext(
  question: string,
  priorContractText: string,
  priorAuditReport: string
): string {
  const qLower = question.toLowerCase();
  const lines = priorContractText
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 15);

  // 1. Direct section number reference (e.g. "Section 9.1", "Section 9", "7.2", "11.4")
  const secMatch = question.match(/\b(?:section|sec\.?|clause)\s*(\d+(?:\.\d+)?)\b/i) ||
    question.match(/\b(\d+\.\d+)\b/);
  if (secMatch && lines.length > 0) {
    const secNum = secMatch[1];
    const exactLine = lines.find((line) =>
      new RegExp(`\\b(?:section\\s+)?${secNum.replace(".", "\\.")}(?:\\b|\\.)`, "i").test(line)
    );
    if (exactLine) return exactLine;
  }

  // 2. Topic keyword matching against prior contract lines
  const topicMatchers: Array<{ q: RegExp; line: RegExp }> = [
    { q: /\b(ai|train|model|data|license|perpetual)\b/i, line: /\b(train|ai|model|customer data|perpetual|irrevocable)\b/i },
    { q: /\b(liabilit|indemn|cap|damages|unlimited)\b/i, line: /\b(indemnif|liability|without limit|cap|consequential)\b/i },
    { q: /\b(renew|auto-renew|cancel|notice|expir|term)\b/i, line: /\b(renew|evergreen|prior to expiration|notice)\b/i },
    { q: /\b(arbitrat|class action|dispute|venue)\b/i, line: /\b(arbitrat|class action|jury|venue)\b/i },
    { q: /\b(breach|security|gdpr|notify|incident)\b/i, line: /\b(breach|notify|incident|30 days)\b/i },
  ];

  for (const matcher of topicMatchers) {
    if (matcher.q.test(qLower)) {
      const matchedLine = lines.find((line) => matcher.line.test(line));
      if (matchedLine) return matchedLine;
    }
  }

  // 3. Fallback: pick the highest-risk clause line from the prior contract, or full contract text
  const highSignalLine = lines.find((line) =>
    /\b(indemnif|without limit|unlimited liability|train|perpetual|auto-renew|automatically renew|binding arbitration)\b/i.test(
      line
    )
  );
  if (highSignalLine) return highSignalLine;

  if (priorContractText.trim().length >= 10) {
    return priorContractText.slice(0, 3000);
  }
  return priorAuditReport.slice(0, 1200) || question;
}

function extractBriefFromPriorReport(reportText: string): {
  target: string;
  verdict: "PASS" | "WARN" | "FAIL";
  summary: string;
} {
  const upper = reportText.toUpperCase();
  const verdict: "PASS" | "WARN" | "FAIL" =
    upper.includes("CRITICAL RISK") || upper.includes("HIGH RISK") || upper.includes("NON-CONFORMING")
      ? "FAIL"
      : upper.includes("MODERATE RISK") || upper.includes("MEDIUM RISK")
        ? "WARN"
        : "PASS";

  const scoreMatch = reportText.match(/Score\s+(\d+\/100)/i);
  const clauseMatch = reportText.match(/(\d+)\s+clause\(s\)\s+flagged/i);
  const piiMatch = reportText.match(/(\d+)\s+PII\s+masked/i);

  const flaggedTitles = [...reportText.matchAll(/- \*\*\[[A-Z]+\]\s+([^*]+)\*\*/g)]
    .map((m) => m[1].trim())
    .slice(0, 4);

  const parts: string[] = [];
  if (upper.includes("CRITICAL RISK")) parts.push("Critical Risk");
  else if (upper.includes("HIGH RISK")) parts.push("High Risk");
  else if (upper.includes("MODERATE RISK")) parts.push("Moderate Risk");
  else if (upper.includes("LOW RISK")) parts.push("Low Risk");

  if (scoreMatch) parts.push(`Score ${scoreMatch[1]}`);
  if (clauseMatch) parts.push(`${clauseMatch[1]} flagged clause(s)`);
  if (piiMatch) parts.push(`${piiMatch[1]} PII item(s) masked locally`);
  if (flaggedTitles.length > 0) parts.push(`Flagged: ${flaggedTitles.join("; ")}`);

  return {
    target: "Contract Risk Audit",
    verdict,
    summary:
      parts.length > 0
        ? `${parts.join(" · ")}. Zero raw PII stored.`
        : "Redacted LegalEase compliance audit brief saved locally.",
  };
}
