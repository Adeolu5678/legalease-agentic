// LegalEase Agentic Web Node — site-owned browser actions module.
// When booted inside the LegalEase app, actions delegate to the registered
// TypeScript runtime (window.__LEGALEASE_SITE_ACTIONS__) backed by src/lib/*.
// Standalone bridge callers fall back to lightweight local implementations.

const BRIEF_STORE_KEY = "legalease-agentic-briefs-v1";

function readBriefs() {
  try {
    const raw = localStorage.getItem(BRIEF_STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function basicRedact(text) {
  let count = 0;
  const vaultKeys = [];
  const replace = (src, re, label) =>
    src.replace(re, () => {
      count += 1;
      const token = `[${label}_${count}]`;
      vaultKeys.push(token);
      return token;
    });
  let out = String(text || "");
  out = replace(out, /\b\d{3}-\d{2}-\d{4}\b/g, "SSN");
  out = replace(out, /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "EMAIL");
  out = replace(out, /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,})\b/g, "API_SECRET");
  return { redactedText: out, totalMasked: count, vaultKeys };
}

export function getSiteActions() {
  if (
    typeof window !== "undefined" &&
    Array.isArray(window.__LEGALEASE_SITE_ACTIONS__) &&
    window.__LEGALEASE_SITE_ACTIONS__.length > 0
  ) {
    return window.__LEGALEASE_SITE_ACTIONS__;
  }

  return [
    {
      name: "mask_pii",
      description:
        "Masks sensitive PII and secrets locally in-browser without exposing raw vault values.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 8000,
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, maxLength: 50000 }
        },
        required: ["text"],
        additionalProperties: false
      },
      async execute(args) {
        const res = basicRedact(args.text);
        return {
          ok: true,
          redactedText: res.redactedText,
          totalMasked: res.totalMasked,
          countsByCategory: {},
          vaultKeys: res.vaultKeys
        };
      }
    },
    {
      name: "analyze_contract",
      description:
        "Redacts PII locally first, then evaluates contract text for high-risk clauses.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 12000,
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, maxLength: 50000 }
        },
        required: ["text"],
        additionalProperties: false
      },
      async execute(args) {
        const red = basicRedact(args.text);
        const lower = red.redactedText.toLowerCase();
        const clauses = [];
        if (/unlimited liability|without limit|without cap|uncapped/.test(lower)) {
          clauses.push({
            id: "h-liability",
            title: "Uncapped or Asymmetric Indemnification / Liability",
            category: "Liability",
            severity: "critical"
          });
        }
        if (/train(?:ing)? .*models|perpetual.*license/.test(lower)) {
          clauses.push({
            id: "h-ai-training",
            title: "Broad License to Train AI Models on Customer Data",
            category: "Data Privacy & AI",
            severity: "critical"
          });
        }
        if (/auto-?renew|automatically renew|evergreen/.test(lower)) {
          clauses.push({
            id: "h-auto-renew",
            title: "Silent Auto-Renewal",
            category: "Auto-Renewal",
            severity: "high"
          });
        }
        const highRiskCount = clauses.filter(
          (c) => c.severity === "critical" || c.severity === "high"
        ).length;
        return {
          ok: true,
          totalMasked: red.totalMasked,
          overallRisk: highRiskCount >= 2 ? "Critical" : highRiskCount === 1 ? "Elevated" : "Low",
          summary: `Flagged ${clauses.length} risk clause(s) after masking ${red.totalMasked} PII item(s).`,
          clauseCount: clauses.length,
          highRiskCount,
          clauses
        };
      }
    },
    {
      name: "inspect_agentic_site",
      description:
        "Fetches a target site's agent-manifest.json and declared network JSON and evaluates Open Agentic Web MVP Profile 0.3 conformance.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      timeoutMs: 12000,
      inputSchema: {
        type: "object",
        properties: {
          siteUrl: { type: "string", minLength: 8, maxLength: 500 }
        },
        required: ["siteUrl"],
        additionalProperties: false
      },
      async execute(args, { signal } = {}) {
        const clean = String(args.siteUrl || "")
          .trim()
          .replace(/\/agent-manifest\.json$/i, "")
          .replace(/\/$/, "");
        const manifestUrl = `${clean}/agent-manifest.json`;
        const resp = await fetch(manifestUrl, {
          signal,
          cache: "no-store",
          credentials: "omit"
        });
        if (!resp.ok) {
          return {
            ok: false,
            manifestUrl,
            conforming: false,
            errors: [`Manifest fetch returned HTTP ${resp.status}.`],
            checks: [{ name: "manifest_fetch", passed: false, detail: `HTTP ${resp.status}` }]
          };
        }
        const manifest = await resp.json();
        const primary = Array.isArray(manifest.networks) ? manifest.networks[0] : null;
        const errors = [];
        if (!primary) errors.push("Manifest must declare a non-empty 'networks' array.");
        return {
          ok: true,
          manifestUrl,
          conforming: errors.length === 0,
          brand: String(manifest.brand || "Unknown"),
          primaryNetwork: primary?.name || null,
          frontMan: primary?.front_man || null,
          corsAllowOrigin: resp.headers.get("access-control-allow-origin") || "",
          errors,
          checks: [{ name: "manifest_fetch", passed: true, detail: "Manifest fetched" }]
        };
      }
    },
    {
      name: "save_compliance_brief",
      description:
        "Persists a redacted-only compliance brief into origin-scoped browser storage. Requires explicit user confirmation.",
      effect: "write",
      availability: "local-only",
      callerOrigins: [],
      timeoutMs: 5000,
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", minLength: 1, maxLength: 300 },
          verdict: { type: "string", enum: ["PASS", "WARN", "FAIL"] },
          summary: { type: "string", minLength: 5, maxLength: 2000 }
        },
        required: ["target", "verdict", "summary"],
        additionalProperties: false
      },
      async execute(args, { requestId } = {}) {
        const current = readBriefs();
        const existing = current.find((item) => item.requestId === requestId);
        if (existing) {
          return { ok: true, saved: true, idempotentReplay: true, briefId: existing.id };
        }
        const entry = {
          id: `brief_${Date.now().toString(36)}`,
          requestId: requestId || `req_${Date.now().toString(36)}`,
          target: basicRedact(args.target).redactedText,
          verdict: String(args.verdict),
          summary: basicRedact(args.summary).redactedText,
          savedAt: new Date().toISOString()
        };
        const updated = [entry, ...current].slice(0, 25);
        localStorage.setItem(BRIEF_STORE_KEY, JSON.stringify(updated));
        return {
          ok: true,
          saved: true,
          briefId: entry.id,
          verdict: entry.verdict,
          savedAt: entry.savedAt,
          totalStored: updated.length
        };
      }
    }
  ];
}
