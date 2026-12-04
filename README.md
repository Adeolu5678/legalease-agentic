# LegalEase Agentic — Open Agentic Web Node (MVP Profile 0.3)

**Privacy-first legal contract review application and Open Agentic Web MVP Profile 0.3 node.**

LegalEase pairs an offline-first contract, NDA, MSA, and privacy-policy analyzer (**Document Review**) with a self-contained, browser-executed multi-agent node (**Agentic Web**) that enforces local PII vault redaction, strict `sly_data` zero-PII boundaries, caller-locked BYOK routing, and consented cross-origin peer composition.

---

## Open Agentic Web Discovery & Public Endpoints

Every static artifact conforms to **Open Agentic Web MVP Profile 0.3** with CORS headers configured in `public/_headers`:

| Endpoint | Purpose |
| :--- | :--- |
| `/agent-manifest.json` | Root site manifest declaring `legalease_node`, `front_man: legal_concierge`, `allowed_peers`, `llm_router`, `linking`, and `actions` |
| `/legalease_node.network.json` | 4-specialist Neuro SAN network graph (`legal_concierge` + `pii_vault_guardian`, `clause_risk_analyst`, `redline_negotiator`, `spec_conformance_auditor`) and `peer_compliance_verifier` link slot |
| `/links.json` | Published link slot bindings (`peer_compliance_verifier -> ./peers/compliance_verifier`) |
| `/.well-known/agent-card.json` | A2A-compatible agent card for discovery interoperability |
| `/peers/agent-manifest.json` | Built-in leaf peer (`compliance_verifier`) declaring an untrusted router to prove caller-router locking |
| `/bridge/action-bridge.html` | Origin-checked `nsdeploy-bridge/v1` iframe action bridge |
| `/runtime.js` | Browser runtime facade (`window.LegalEaseAgentRuntime`) wired to the live `OpenAgenticEngine` |

Open the Agentic Web workbench directly via `?mode=agentic` or `#agentic`, or switch between **Document Review** and **Agentic Web** from the top bar.

---

## Zero-PII `sly_data` Boundary & Security Architecture

```mermaid
flowchart LR
    User["User / Contract Text"] --> Front["legal_concierge (front_man)"]
    Front --> PII["pii_vault_guardian (mask_pii)"]
    Front --> Risk["clause_risk_analyst (analyze_contract)"]
    Front --> Redline["redline_negotiator (negotiate_clause / explain_clause)"]
    Front --> Spec["spec_conformance_auditor (inspect_agentic_site)"]
    Front -->|"sly_data Firewall\nAllowed: review_session_id, jurisdiction_hint\nStripped: raw_pii_vault, ssn, aws_key"| Peer["peer_compliance_verifier (compliance_verifier)"]
    Front -->|"Write Confirmation Modal"| Brief["save_compliance_brief (Redacted Local Storage)"]
```

- **Local Deterministic PII Vault (`src/lib/piiRedactor.ts`):** Masks SSNs, EINs, Luhn-validated cards, IBANs, emails, phone numbers, IPv4 addresses, JWTs, AWS keys, API secrets, and custom confidential terms in browser memory before analysis or persistence.
- **Strict `sly_data` Allowlist Firewall:** Every agent-to-agent and cross-origin peer boundary filters `sly_data` strictly against `allow.to_downstream.sly_data` and `allow.to_upstream.sly_data`. Raw PII keys (`raw_pii_vault`, `ssn`, `aws_key`) are stripped and logged in `sly_data_boundary` trace events.
- **Caller-Locked Router Enforcement:** External peer networks execute locally inside the caller's browser on the caller's active router. A peer manifest's declared `llm_router` is ignored and never receives the user's BYOK key.
- **Interactive Consent & Write Confirmation:** Cross-origin peer calls require explicit user approval (`Allow Once`, `Always Allow Origin`, or `Decline`). State-mutating site actions (`save_compliance_brief`) require explicit confirmation and re-redact all fields before writing to `legalease-agentic-briefs-v1`.

---

## Reusable `src/agentic/` Browser Runtime

The Open Agentic Web runtime in `src/agentic/` is framework-agnostic TypeScript and runs with zero server dependencies:

- `src/agentic/spec.ts`: MVP Profile 0.3 manifest & network validators, `filterConfig`, `filterSlyData`, `redactSlyData`, `parsePeerTarget`, and peer policy checks.
- `src/agentic/engine.ts`: `OpenAgenticEngine` — compiles root and peer networks, enforces recursion/depth/call budgets, emits structured trace events, and enforces `sly_data` boundaries and consent hooks.
- `src/agentic/actions.ts`: `ActionRegistry` — strict JSON-schema validation, 64 KB payload cap, prototype-pollution guards, caller-origin checks, idempotent receipts, and write-confirmation gates.
- `src/agentic/byok.ts`: Caller router selection (`browser://mock`, Gemini CORS, OpenAI, OpenRouter, local Ollama), peer router locking, and secret redaction from logs/errors.
- `src/agentic/llm.ts`: OpenAI-compatible browser fetch client plus deterministic `$0` `browser://mock` multi-agent router for offline/judge demos.
- `src/agentic/legalActions.ts`: Real LegalEase site actions (`mask_pii`, `analyze_contract`, `negotiate_clause`, `explain_clause`, `inspect_agentic_site`, `save_compliance_brief`) backed by `src/lib/*`.
- `src/agentic/markdown.ts`: Safe HTML-escaped Markdown renderer for assistant outputs.

---

## Document Review Mode (HybridDoc Brief)

Switching to **Document Review** preserves LegalEase's full hybrid contract review workflow:

- Client-side `.pdf`, `.docx`, `.txt`, `.md`, and image ingestion with zero backend upload.
- Four-stage privacy pipeline: Stage 0 local PII vault, optional Stage 0.5 on-device semantic PII scrub, Stage 1 on-device Gemini Nano / heuristic triage, and Stage 2 PII-redacted cloud escalation via Firebase AI Logic + App Check.
- Clause-by-clause redline negotiation, compiled contract diff view, PDF auto-signing, and offline PWA support.

---

## Quick Start & Verification

### 1. Install Dependencies

```bash
npm install
```

### 2. Run Locally

```bash
npm run dev
```

Visit `http://localhost:5173/?mode=agentic` to open the Agentic Web workbench directly, or `http://localhost:5173/` for Document Review.

### 3. Verify (Typecheck, Offline Tests, Build, LF Line Endings)

```bash
npm run typecheck
npm test
npm run build
npm run check:lf
```

All automated tests run strictly offline with zero outbound network calls.

---

## License

Apache License 2.0 — see [LICENSE](LICENSE).
