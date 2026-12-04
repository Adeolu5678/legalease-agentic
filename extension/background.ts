// Background service worker for LegalEase extension.
// Toolbar icon toggles the floating LegalEase drawer in the active tab.
chrome.action.onClicked.addListener((tab) => {
  if (tab.id) {
    chrome.tabs.sendMessage(tab.id, { type: 'LEGALEASE_TOGGLE_DRAWER' }).catch(() => {});
  }
});

interface CloudDraftRequest {
  type: 'LEGALEASE_CLOUD_DRAFT';
  prompt: string;
  previousDraft?: string;
  apiKey?: string;
}

interface CompanionExplainRequest {
  type: 'LEGALEASE_COMPANION_EXPLAIN';
  selectedText: string;
  documentContext?: string;
  followUpQuestion?: string;
  question?: string;
  apiKey?: string;
}

interface OpenOrFocusTabRequest {
  type: 'LEGALEASE_OPEN_OR_FOCUS_TAB';
  url: string;
  resumeCompanion?: boolean;
}

type BackgroundRequest = CloudDraftRequest | CompanionExplainRequest | OpenOrFocusTabRequest;

function callGemini(
  apiKey: string,
  systemInstruction: string,
  userPrompt: string,
  sendResponse: (res: { ok: boolean; text?: string; error?: string }) => void,
): void {
  fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      }),
    },
  )
    .then(async (res) => {
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        sendResponse({ ok: false, error: `HTTP ${res.status}: ${errText}` });
        return;
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? '')
        .join('')
        .trim();
      if (!text) {
        sendResponse({ ok: false, error: 'Empty response from Gemini.' });
        return;
      }
      sendResponse({ ok: true, text });
    })
    .catch((err: unknown) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : 'Request failed.',
      });
    });
}

chrome.runtime.onMessage.addListener((rawMessage: unknown, _sender, sendResponse) => {
  const message = rawMessage as Partial<BackgroundRequest> | null;
  if (!message) {
    return false;
  }

  if (message.type === 'LEGALEASE_OPEN_OR_FOCUS_TAB') {
    const targetUrl = typeof message.url === 'string' ? message.url.trim() : '';
    if (!targetUrl) {
      sendResponse({ ok: false, error: 'Missing URL.' });
      return false;
    }
    const normalize = (u: string) => u.split('#')[0].replace(/\/$/, '');
    const targetNorm = normalize(targetUrl);
    const chromeAny = chrome as unknown as {
      tabs: {
        query: (q: Record<string, unknown>, cb: (tabs: Array<{ id?: number; windowId?: number; url?: string }>) => void) => void;
        update: (id: number, props: Record<string, unknown>) => Promise<unknown>;
        create: (props: Record<string, unknown>) => Promise<unknown>;
        sendMessage: (id: number, msg: unknown) => Promise<unknown>;
      };
      windows?: {
        update: (id: number, props: Record<string, unknown>) => Promise<unknown>;
      };
    };
    chromeAny.tabs.query({}, (tabs) => {
      const existing = tabs.find(
        (t) => t.url && (t.url === targetUrl || normalize(t.url) === targetNorm),
      );
      if (existing && typeof existing.id === 'number') {
        if (typeof existing.windowId === 'number') {
          chromeAny.windows?.update(existing.windowId, { focused: true }).catch(() => {});
        }
        chromeAny.tabs.update(existing.id, { active: true }).then(() => {
          if (message.resumeCompanion && typeof existing.id === 'number') {
            chromeAny.tabs
              .sendMessage(existing.id, { type: 'LEGALEASE_RESUME_COMPANION_JUMP' })
              .catch(() => {});
          }
          sendResponse({ ok: true, focused: true });
        }).catch(() => {
          sendResponse({ ok: false, error: 'Failed to focus tab.' });
        });
      } else {
        chromeAny.tabs.create({ url: targetUrl }).then(() => {
          sendResponse({ ok: true, created: true });
        }).catch(() => {
          sendResponse({ ok: false, error: 'Failed to create tab.' });
        });
      }
    });
    return true;
  }

  if (message.type !== 'LEGALEASE_CLOUD_DRAFT' && message.type !== 'LEGALEASE_COMPANION_EXPLAIN') {
    return false;
  }

  const apiKey = message.apiKey?.trim();
  if (!apiKey) {
    sendResponse({ ok: false, error: 'Missing Gemini API key.' });
    return false;
  }

  if (message.type === 'LEGALEASE_COMPANION_EXPLAIN') {
    if (typeof message.selectedText !== 'string' || !message.selectedText.trim()) {
      sendResponse({ ok: false, error: 'Missing selected text.' });
      return false;
    }
    const followUp = (message.followUpQuestion ?? message.question)?.trim();
    const docContext = message.documentContext?.trim().slice(0, 45000);
    const contextBlock = docContext ? `Document context:\n${docContext}\n\n` : '';
    const systemInstruction = followUp
      ? 'You are LegalEase Companion, a direct, conversational legal assistant. Answer the user\'s exact question directly and concisely in plain everyday English using the provided document context and highlighted text. If the user asks to navigate to, jump to, or review a specific section (e.g., Section 11.4), locate that section in the document context and explain it clearly. Do not use a "What this means for you / Watch out for" template.'
      : 'You are LegalEase Companion. Explain the highlighted legal text in plain, everyday English — zero legal jargon, max 3-4 short sentences total. Structure your answer with two short parts: "What this means for you:" and "Watch out for:". Be direct, practical, and easy to read.';
    const userPrompt = followUp
      ? `${contextBlock}Highlighted text:\n"${message.selectedText.trim()}"\n\nUser question: ${followUp}`
      : `${contextBlock}Explain this highlighted text in plain everyday English:\n"${message.selectedText.trim()}"`;
    callGemini(apiKey, systemInstruction, userPrompt, sendResponse);
    return true;
  }

  const draftMsg = message as Partial<CloudDraftRequest>;
  if (typeof draftMsg.prompt !== 'string') {
    return false;
  }

  const systemInstruction =
    'You are LegalEase, a commercial contract drafting assistant. When the user asks to draft a contract and key details (parties, role/scope, compensation/equity, jurisdiction) are missing or they ask to walk through details, do NOT draft the full contract yet — ask ONE short, friendly clarifying question at a time (never a list of 5 questions at once). Draft the full contract only once the user has provided the key details or explicitly says "draft it now". When drafting the full contract (e.g., co-founder agreement, NDA, freelance contract, MSA), output a complete, properly structured legal contract with: (1) Title, Parties & Effective Date ([COMPANY_NAME], [COUNTERPARTY_NAME], [DATE]); (2) Numbered Sections covering Scope/Role, Compensation/Equity & Vesting (if applicable), Intellectual Property Assignment, Confidentiality, Term & Termination, Limitation of Liability, and Governing Law & Dispute Resolution; and (3) a Signature Block. Only output a single standalone clause if the user explicitly asks for a single clause. Return only the ready-to-insert legal text with no preamble or markdown fences.';
  const userPrompt = draftMsg.previousDraft
    ? `Refine the following contract draft based on this instruction: "${draftMsg.prompt}".\n\nCurrent draft:\n${draftMsg.previousDraft}`
    : `Draft a clear, balanced contract or clause for: "${draftMsg.prompt}".`;

  callGemini(apiKey, systemInstruction, userPrompt, sendResponse);
  return true;
});

export {};
