import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OpenAgenticEngine } from "../src/agentic/engine";
import { createLegalEaseSiteActions } from "../src/agentic/legalActions";
import { LlmClient } from "../src/agentic/llm";

const PUBLIC_DIR = resolve(process.cwd(), "public");
const ORIGIN = "http://127.0.0.1:5173";

function makeJsonResponse(data: unknown, status = 200, cors = "*"): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cors) headers["Access-Control-Allow-Origin"] = cors;
  return new Response(JSON.stringify(data), { status, headers });
}

function createOfflinePublicFetch(
  extraRoutes: Record<string, () => Response> = {}
): typeof fetch {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (extraRoutes[url]) {
      return extraRoutes[url]();
    }

    if (url.startsWith(`${ORIGIN}/`)) {
      const rel = url.slice(ORIGIN.length + 1);
      try {
        const text = readFileSync(resolve(PUBLIC_DIR, rel), "utf8");
        return new Response(text, {
          status: 200,
          headers: {
            "Content-Type": rel.endsWith(".json")
              ? "application/json"
              : "application/javascript",
            "Access-Control-Allow-Origin": "*",
          },
        });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    }

    return new Response("Not Found (offline test harness)", { status: 404 });
  };
}

describe("OpenAgenticEngine hardened runtime & LegalEase real actions (offline)", () => {
  it("runs real mask_pii + analyze_contract through OpenAgenticEngine without hardcoding PASS", async () => {
    const fetchImpl = createOfflinePublicFetch();
    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      byokKey: "sk-super-secret-byok-key-9999",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
      onActionConfirm: async () => false,
    });

    await engine.loadTop();
    // Explicit browser://mock override stays on browser://mock even with byokKey set
    expect(engine.getActiveRouterInfo()?.baseUrl).toBe("browser://mock");
    expect(engine.getActiveRouterInfo()?.mock).toBe(true);

    const riskyContract = [
      "Please mask PII and analyze this contract:",
      "Contact jane.doe@acmecorp.com, SSN 123-45-6789, API key sk-live-AbCdEfGhIjKlMnOpQrStUvWx.",
      "Customer shall indemnify Vendor without limit for all claims, while Vendor's aggregate liability shall not exceed $100.",
      "Vendor receives a perpetual royalty-free license to train AI models on all Customer Data.",
      "This agreement shall automatically renew unless Customer gives 90 days written notice prior to expiration.",
    ].join(" ");

    const res = await engine.runTurn(riskyContract, {
      slyData: {
        review_session_id: "sess-legal-01",
        raw_pii_vault: { "[SSN_1]": "123-45-6789" },
      },
    });

    // Verify raw secrets never appear in report or trace
    expect(res.text).not.toContain("123-45-6789");
    expect(res.text).not.toContain("jane.doe@acmecorp.com");
    expect(res.text).not.toContain("sk-live-AbCdEfGhIjKlMnOpQrStUvWx");
    expect(JSON.stringify(res.trace)).not.toContain("sk-super-secret-byok-key-9999");

    // Verify real risk analysis verdict (Critical/Elevated, NOT hardcoded PASS)
    expect(res.text).toMatch(/CRITICAL RISK|HIGH RISK/i);
    expect(res.text).toContain("PII Vault Redaction");
    expect(res.text).toContain("Contract Risk Analysis");

    // Verify both downstream and upstream sly_data_boundary events were emitted and raw_pii_vault was stripped
    const boundaries = res.trace.filter((e) => e.kind === "sly_data_boundary");
    const downstreamEvents = boundaries.filter((e) => e.detail.direction === "downstream");
    const upstreamEvents = boundaries.filter((e) => e.detail.direction === "upstream");
    expect(downstreamEvents.length).toBeGreaterThanOrEqual(2);
    expect(upstreamEvents.length).toBeGreaterThanOrEqual(2);

    for (const ev of downstreamEvents) {
      expect(ev.detail.forwardedKeys).not.toContain("raw_pii_vault");
    }
    for (const ev of upstreamEvents) {
      expect(ev.detail.returnedKeys).not.toContain("raw_pii_vault");
    }
  });

  it("does NOT add peer origin to runtimeAllowedPeers when consent is declined", async () => {
    const unlistedOrigin = "https://unlisted-peer.example";
    const fetchImpl = createOfflinePublicFetch({
      [`${unlistedOrigin}/agent-manifest.json`]: () =>
        makeJsonResponse(
          JSON.parse(readFileSync(resolve(PUBLIC_DIR, "peers/agent-manifest.json"), "utf8"))
        ),
      [`${unlistedOrigin}/compliance_verifier.network.json`]: () =>
        makeJsonResponse(
          JSON.parse(
            readFileSync(resolve(PUBLIC_DIR, "peers/compliance_verifier.network.json"), "utf8")
          )
        ),
    });

    let consentCalls = 0;
    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
      onConsent: async () => {
        consentCalls += 1;
        return "decline";
      },
    });

    await engine.loadTop();
    expect(engine.runtimeAllowedPeers.has(unlistedOrigin)).toBe(false);

    const declined = await engine.runPeerQuery(
      `${unlistedOrigin}/compliance_verifier`,
      "Check compliance posture",
      { review_session_id: "sess-1", raw_pii_vault: "secret-ssn" }
    );
    expect(consentCalls).toBe(1);
    expect(declined.text).toMatch(/declined/i);
    // Critical security invariant: declining consent MUST NOT whitelist the origin
    expect(engine.runtimeAllowedPeers.has(unlistedOrigin)).toBe(false);
  });

  it("locks peer compliance_verifier to caller router and strips raw PII from sly_data across peer hops", async () => {
    const fetchImpl = createOfflinePublicFetch();
    let approvedOrigins: string[] = [];

    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      byokKey: "sk-caller-only-secret-key-5555",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
      onConsent: async (req) => {
        approvedOrigins.push(req.peerOrigin);
        // Consent prompt must only advertise allowed sly_data keys
        expect(req.allowedSlyKeys).toEqual(["review_session_id"]);
        return "allow";
      },
    });

    await engine.loadTop();
    const res = await engine.runTurn(
      "Invoke peer_compliance_verifier to verify sly_data isolation.",
      {
        slyData: {
          review_session_id: "sess-peer-01",
          raw_pii_vault: { "[SSN_1]": "123-45-6789" },
          ssn: "123-45-6789",
        },
      }
    );

    expect(approvedOrigins).toEqual([ORIGIN]);
    expect(engine.runtimeAllowedPeers.has(ORIGIN)).toBe(true);

    const remoteCall = res.trace.find((e) => e.kind === "remote_call");
    expect(remoteCall).toBeDefined();
    // Peer declares https://untrusted-peer-router.example/v1, which MUST be ignored!
    expect(remoteCall?.detail.callerRouterUsed).toBe("browser://mock");
    expect(remoteCall?.detail.peerManifestDeclaredRouterIgnored).toBe(
      "https://untrusted-peer-router.example/v1"
    );

    const peerBoundary = res.trace.find(
      (e) => e.kind === "sly_data_boundary" && typeof e.detail.targetPeer === "string"
    );
    expect(peerBoundary?.detail.forwardedKeys).toEqual(["review_session_id"]);
    expect(peerBoundary?.detail.forwardedKeys).not.toContain("raw_pii_vault");
    expect(peerBoundary?.detail.forwardedKeys).not.toContain("ssn");
    expect(JSON.stringify(res.trace)).not.toContain("sk-caller-only-secret-key-5555");
  });

  it("reports FAIL / NON-CONFORMING on broken site inspection and CONFORMING on valid site", async () => {
    const brokenOrigin = "https://broken-site.example";
    const fetchImpl = createOfflinePublicFetch({
      [`${brokenOrigin}/agent-manifest.json`]: () =>
        makeJsonResponse({ brand: "Broken", networks: [] }, 200, ""),
    });

    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
    });

    await engine.loadTop();

    // Valid self inspection
    const goodRes = await engine.runTurn(`Check MVP 0.3 conformance for ${ORIGIN}`);
    expect(goodRes.text).toContain("CONFORMING");
    expect(goodRes.text).not.toContain("NON-CONFORMING");

    // Broken site inspection MUST report FAIL / NON-CONFORMING (never hardcoded PASS)
    const badRes = await engine.runTurn(`Check MVP 0.3 conformance for ${brokenOrigin}`);
    expect(badRes.text).toContain("NON-CONFORMING");
    expect(badRes.text).toContain("| FAIL |");
  });

  it("gates save_compliance_brief behind write confirmation and redacts PII before storing", async () => {
    const fetchImpl = createOfflinePublicFetch();
    let confirmCalls = 0;

    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
      onActionConfirm: async () => {
        confirmCalls += 1;
        return true;
      },
    });

    await engine.loadTop();
    const res = await engine.runTurn(
      "Analyze and save a compliance brief for contract with alice@example.com and unlimited liability."
    );

    expect(confirmCalls).toBe(1);
    expect(res.text).toContain("Compliance Brief Saved");
    expect(res.text).not.toContain("alice@example.com");
  });

  it("pauses execution deadline while awaiting onConsent and onActionConfirm modals", async () => {
    const fetchImpl = createOfflinePublicFetch();

    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      timeoutMs: 80,
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
      onConsent: async () => {
        await new Promise((r) => setTimeout(r, 140));
        return "allow";
      },
      onActionConfirm: async () => {
        await new Promise((r) => setTimeout(r, 140));
        return true;
      },
    });

    await engine.loadTop();

    // Consent wait (140ms) > timeoutMs (80ms) must NOT fail with Execution deadline exceeded
    const peerRes = await engine.runPeerQuery(
      "./peers/compliance_verifier",
      "Verify compliance posture",
      { review_session_id: "sess-timeout-1", raw_pii_vault: "secret" }
    );
    expect(peerRes.text).toContain("compliance verification");

    // Write confirmation wait (140ms) > timeoutMs (80ms) must NOT fail with Execution deadline exceeded
    const writeRes = await engine.runTurn(
      "Analyze and save a compliance brief for contract with unlimited liability."
    );
    expect(writeRes.text).toContain("Compliance Brief Saved");
  });

  it("answers follow-up questions using prior audit context instead of re-auditing the question", async () => {
    const fetchImpl = createOfflinePublicFetch();
    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
    });

    await engine.loadTop();

    const initialContract = [
      "Mask PII and analyze this Master Services Agreement for legal risks:",
      "Section 7.2 (Liability): Customer shall indemnify Vendor without limit or cap for any direct, indirect, or consequential damages.",
      "Section 9.1 (Data & AI): Customer grants Vendor a perpetual, irrevocable, royalty-free license to use all Customer Data to train Vendor AI models.",
      "Section 11.4 (Renewal): This Agreement shall automatically renew for successive 24-month terms unless written notice is received at least 90 days prior to expiration.",
    ].join("\n");

    const auditRes = await engine.runTurn(initialContract);
    expect(auditRes.text).toMatch(/CRITICAL RISK|HIGH RISK/i);

    // Follow-up explanation question about Section 9.1 must NOT run analyze_contract or return LOW RISK 15/100
    const explainRes = await engine.runTurn("Why is Section 9.1 risky?");
    expect(explainRes.text).toContain("Plain-English Clause Explanation");
    expect(explainRes.text).toMatch(/AI|train|model|Customer Data/i);
    expect(explainRes.text).not.toContain("Score 15/100");
    expect(explainRes.text).not.toContain("Contract Risk Analysis");

    // Follow-up rewrite question must route to negotiate_clause
    const rewriteRes = await engine.runTurn("Draft a safer rewrite for Section 9.1");
    expect(rewriteRes.text).toContain("Redline Counter-Proposal");
    expect(rewriteRes.text).toMatch(/Zero Data Retention|No Model Training|train/i);
    expect(rewriteRes.text).not.toContain("Score 15/100");
  });

  it("publishes valid public/peers/.well-known/agent-card.json and passes built-in peer inspection", async () => {
    const cardPath = resolve(PUBLIC_DIR, "peers/.well-known/agent-card.json");
    const rawCard = JSON.parse(readFileSync(cardPath, "utf8")) as Record<string, unknown>;
    expect(rawCard.name).toBe("LegalEase Compliance Verifier");
    expect(rawCard.url).toBe("https://legalease-agentic.nuelbuilds.dev/peers/");
    expect(Array.isArray(rawCard.skills)).toBe(true);

    const fetchImpl = createOfflinePublicFetch();
    const engine = new OpenAgenticEngine({
      originUrl: ORIGIN,
      fetchImpl,
      routerOverride: "browser://mock",
      siteActions: createLegalEaseSiteActions({ fetchImpl }),
    });

    await engine.loadTop();
    const { receipt } = await engine.invokeSiteAction("inspect_agentic_site", {
      siteUrl: `${ORIGIN}/peers`,
    });
    expect(receipt.status).toBe("succeeded");
    const result = receipt.result as {
      conforming: boolean;
      hasAgentCard: boolean;
      checks: Array<{ name: string; passed: boolean }>;
    };
    expect(result.conforming).toBe(true);
    expect(result.hasAgentCard).toBe(true);
    expect(result.checks.every((c) => c.passed)).toBe(true);
  });

  it("retries HTTP 429 with backoff and succeeds on subsequent 200 OK", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "Rate limit, try again in 0.01s" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "0.01" },
        });
      }
      return makeJsonResponse({
        model: "test-model",
        choices: [{ message: { content: "Retry succeeded", tool_calls: [] } }],
      });
    };

    const client = new LlmClient({
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test-key",
      fetchImpl: mockFetch,
    });

    const result = await client.complete({
      agentName: "test_agent",
      model: "test-model",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    });

    expect(calls).toBe(2);
    expect(result.content).toBe("Retry succeeded");
    expect(result.modelUsed).toBe("test-model");
  });
});
