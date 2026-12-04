import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OpenAgenticEngine } from "../src/agentic/engine";
import { createLegalEaseSiteActions } from "../src/agentic/legalActions";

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
});
