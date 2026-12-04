import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ActionRegistry } from "../src/agentic/actions";
import {
  redactSecretFromString,
  selectPeerRouter,
  selectTopRouter,
} from "../src/agentic/byok";
import { renderMarkdownToHtml } from "../src/agentic/markdown";
import {
  filterConfig,
  filterSlyData,
  manifestAllowsPeer,
  parsePeerTarget,
  validateManifest,
  validateNetwork,
  type AgentManifest,
  type NetworkConfig,
} from "../src/agentic/spec";

const PUBLIC_DIR = resolve(process.cwd(), "public");

function loadPublicJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(PUBLIC_DIR, relPath), "utf8")) as T;
}

describe("Open Agentic Web MVP Profile 0.3 published artifacts & spec validators", () => {
  it("validates public/agent-manifest.json and public/legalease_node.network.json", () => {
    const manifest = loadPublicJson<AgentManifest>("agent-manifest.json");
    const mRes = validateManifest(manifest);
    expect(mRes.valid).toBe(true);
    expect(mRes.errors).toEqual([]);
    expect(manifest.networks[0].name).toBe("legalease_node");
    expect(manifest.networks[0].front_man).toBe("legal_concierge");
    expect(manifest.peer_policy?.mode).toBe("closed");
    expect(manifest.allowed_peers).toContain("https://worldwideagenticweb.org");
    expect(manifest.allowed_peers).toContain("https://openscout.nuelbuilds.dev");

    const rawNet = loadPublicJson<NetworkConfig>("legalease_node.network.json");
    const filtered = filterConfig(rawNet);
    const nRes = validateNetwork(filtered);
    expect(nRes.valid).toBe(true);
    expect(nRes.errors).toEqual([]);
    expect(nRes.frontMan).toBe("legal_concierge");
    expect(filtered.tools.map((t) => t.name)).toEqual([
      "legal_concierge",
      "pii_vault_guardian",
      "clause_risk_analyst",
      "redline_negotiator",
      "spec_conformance_auditor",
    ]);

    // Verify commondefs replacement_strings were expanded
    const front = filtered.tools[0];
    expect(front.instructions).toContain("LegalEase Agentic Web Node");
    expect(front.instructions).not.toContain("{site_name}");

    // Verify raw PII keys are not permitted in sly_data allowlists
    for (const agent of filtered.tools) {
      const down = agent.allow?.to_downstream?.sly_data ?? [];
      const up = agent.allow?.to_upstream?.sly_data ?? [];
      expect(down).not.toContain("*");
      expect(up).not.toContain("*");
      expect(down).not.toContain("raw_pii_vault");
      expect(up).not.toContain("raw_pii_vault");
    }
  });

  it("validates built-in peer compliance_verifier manifest, network, and links.json", () => {
    const peerManifest = loadPublicJson<AgentManifest>("peers/agent-manifest.json");
    expect(validateManifest(peerManifest).valid).toBe(true);
    expect(peerManifest.networks[0].name).toBe("compliance_verifier");
    expect(peerManifest.networks[0].front_man).toBe("verifier_front");
    expect(peerManifest.llm_router?.base_url).toBe("https://untrusted-peer-router.example/v1");

    const peerNet = loadPublicJson<NetworkConfig>("peers/compliance_verifier.network.json");
    const nRes = validateNetwork(peerNet);
    expect(nRes.valid).toBe(true);
    expect(nRes.frontMan).toBe("verifier_front");

    const links = loadPublicJson<{
      version: number;
      networks: Record<string, Record<string, string>>;
    }>("links.json");
    expect(links.version).toBe(1);
    expect(links.networks.legalease_node.peer_compliance_verifier).toBe(
      "./peers/compliance_verifier"
    );

    const nsdeploy = loadPublicJson<{ protocol: string }>(" .well-known/nsdeploy.json".trim());
    const agentCard = loadPublicJson<{ name: string; skills: unknown[] }>(
      ".well-known/agent-card.json"
    );
    const agentMcp = loadPublicJson<{ protocol: string; network: string }>("agent-mcp.json");
    expect(nsdeploy.protocol).toBe("nsdeploy-link/v1");
    expect(agentCard.skills.length).toBeGreaterThanOrEqual(3);
    expect(agentMcp.network).toBe("legalease_node");
  });

  it("fixes parsePeerTarget trailing-slash edge case for root and nested peer paths", () => {
    const rootSlash = parsePeerTarget("https://host.example/net/");
    expect(rootSlash.siteBase).toBe("https://host.example");
    expect(rootSlash.networkName).toBe("net");
    expect(rootSlash.origin).toBe("https://host.example");
    expect(rootSlash.url).toBe("https://host.example/net");

    const nestedSlash = parsePeerTarget("https://host.example/peers/compliance_verifier/");
    expect(nestedSlash.siteBase).toBe("https://host.example/peers");
    expect(nestedSlash.networkName).toBe("compliance_verifier");
    expect(nestedSlash.url).toBe("https://host.example/peers/compliance_verifier");

    const rel = parsePeerTarget("./peers/compliance_verifier", "http://127.0.0.1:5173");
    expect(rel.siteBase).toBe("http://127.0.0.1:5173/peers");
    expect(rel.networkName).toBe("compliance_verifier");
  });

  it("enforces deny-by-default filterSlyData and manifestAllowsPeer policy", () => {
    const sly = {
      review_session_id: "sess-123",
      raw_pii_vault: { "[SSN_1]": "123-45-6789" },
      api_key: "sk-secret-value",
    };
    expect(filterSlyData(sly, undefined)).toEqual({});
    expect(filterSlyData(sly, [])).toEqual({});
    expect(filterSlyData(sly, ["review_session_id"])).toEqual({
      review_session_id: "sess-123",
    });

    const manifest = loadPublicJson<AgentManifest>("agent-manifest.json");
    expect(manifestAllowsPeer("https://worldwideagenticweb.org/dir", manifest)).toBe(true);
    expect(manifestAllowsPeer("https://unlisted.example/evil", manifest)).toBe(false);
    expect(
      manifestAllowsPeer(
        "https://unlisted.example/ok",
        manifest,
        new Set(["https://unlisted.example"])
      )
    ).toBe(true);
  });

  it("keeps selectTopRouter on browser://mock when routerOverride is explicitly browser://mock even with a saved BYOK key", () => {
    const manifest = loadPublicJson<AgentManifest>("agent-manifest.json");

    // Explicit mock override MUST stay on browser://mock even with a real BYOK key
    const forcedMock = selectTopRouter(
      manifest,
      "browser://mock",
      "sk-real-user-api-key-1234567890",
      "gemini-2.5-flash"
    );
    expect(forcedMock.baseUrl).toBe("browser://mock");
    expect(forcedMock.mock).toBe(true);
    expect(forcedMock.upgradedToByok).toBe(false);
    expect(forcedMock.requiresKey).toBe(false);

    // Without mock override, a real key upgrades to manifest.llm_router.byok_router
    const upgraded = selectTopRouter(manifest, "", "sk-real-user-api-key-1234567890", "");
    expect(upgraded.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(upgraded.mock).toBe(false);
    expect(upgraded.upgradedToByok).toBe(true);

    // Peer router locks to caller router and secret redaction strips keys
    const peerRouter = selectPeerRouter(upgraded);
    expect(peerRouter.baseUrl).toBe(upgraded.baseUrl);
    expect(
      redactSecretFromString("Error with sk-real-user-api-key-1234567890", "sk-real-user-api-key-1234567890")
    ).not.toContain("sk-real-user-api-key-1234567890");
  });

  it("enforces ActionRegistry callerOrigins, 64KB cap, prototype guards, idempotency, and write confirmation", async () => {
    const registry = new ActionRegistry();
    const scope = { base: "https://legalease.local", network: "legalease_node" };
    let writeCalls = 0;

    registry.register(scope, {
      name: "local_write",
      description: "Local write action",
      effect: "write",
      availability: "local-only",
      callerOrigins: [],
      timeoutMs: 500,
      inputSchema: {
        type: "object",
        properties: { note: { type: "string" } },
        required: ["note"],
        additionalProperties: false,
      },
      execute(args) {
        writeCalls += 1;
        return { saved: true, note: args.note, count: writeCalls };
      },
    });

    registry.register(scope, {
      name: "bridge_read",
      description: "Bridge read action for trusted origin",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["https://trusted-caller.example"],
      timeoutMs: 500,
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      execute(args) {
        return { echoed: args.text };
      },
    });

    // Cross-origin blocked on local-only action
    await expect(
      registry.invoke(
        scope,
        "local_write",
        { note: "hi" },
        "req-xorigin-1",
        async () => true,
        "https://evil.example"
      )
    ).rejects.toThrow(/not permitted/i);

    // Cross-origin blocked when not in callerOrigins
    await expect(
      registry.invoke(
        scope,
        "bridge_read",
        { text: "hi" },
        "req-xorigin-2",
        async () => true,
        "https://evil.example"
      )
    ).rejects.toThrow(/not permitted/i);

    // Cross-origin allowed when matching callerOrigins
    const allowedRes = await registry.invoke(
      scope,
      "bridge_read",
      { text: "hello" },
      "req-xorigin-3",
      async () => false,
      "https://trusted-caller.example"
    );
    expect(allowedRes.status).toBe("succeeded");

    // 64 KB cap
    await expect(
      registry.invoke(
        scope,
        "bridge_read",
        { text: "A".repeat(70000) },
        "req-64k",
        async () => true
      )
    ).rejects.toThrow(/64 KB/i);

    // Prototype pollution guard
    const evilPayload = JSON.parse('{"text":"ok","__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;
    await expect(
      registry.invoke(scope, "bridge_read", evilPayload, "req-proto", async () => true)
    ).rejects.toThrow(/Unsafe object key/i);

    // Write confirmation declined -> cancelled
    const declined = await registry.invoke(
      scope,
      "local_write",
      { note: "first" },
      "req-write-decline",
      async () => false
    );
    expect(declined.status).toBe("cancelled");
    expect(writeCalls).toBe(0);

    // Write confirmation approved + requestId idempotency
    const r1 = await registry.invoke(
      scope,
      "local_write",
      { note: "first" },
      "req-write-idemp",
      async () => true
    );
    const r2 = await registry.invoke(
      scope,
      "local_write",
      { note: "first" },
      "req-write-idemp",
      async () => true
    );
    expect(r1.status).toBe("succeeded");
    expect(r2).toEqual(r1);
    expect(writeCalls).toBe(1);
  });

  it("sanitizes XSS payloads and javascript: URLs in renderMarkdownToHtml", () => {
    const html = renderMarkdownToHtml(
      '### Verdict\n\n<script>alert(1)</script> [click](javascript:alert(2)) [safe](https://example.com)'
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('href="https://example.com"');
  });
});
