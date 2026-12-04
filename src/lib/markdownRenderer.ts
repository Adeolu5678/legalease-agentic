const PII_TOKEN_RE =
  /(\[(?:PEM_KEY|API_SECRET|AWS_KEY|JWT|SSN|EIN|CARD|IBAN|EMAIL|PHONE|IPV4|IPV6|ADDRESS|CUSTOM|PERSON|ORG|CODENAME)_\d+\])/g;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInline(
  raw: string,
  options?: { highlightPiiTokens?: boolean }
): string {
  let out = escapeHtml(raw);

  // Inline code first so formatting inside backticks is preserved
  const codeSlots: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code class="md-inline-code">${code}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });

  // Bold + italic, bold, italic, strikethrough
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/(^|[\s(])_([^_]+)_([\s).,;!?]|$)/g, '$1<em>$2</em>$3');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // Links [label](url) - only allow http/https/mailto
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  // Restore inline code
  out = out.replace(/\u0000CODE_(\d+)\u0000/g, (_m, idxStr: string) => {
    return codeSlots[Number(idxStr)] ?? '';
  });

  if (options?.highlightPiiTokens) {
    out = out.replace(
      PII_TOKEN_RE,
      '<mark class="pii-token-highlight">$1</mark>'
    );
  }

  return out;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function renderMarkdownToHtml(
  markdown: string,
  options?: { highlightPiiTokens?: boolean }
): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(escapeHtml(lines[i]));
        i += 1;
      }
      i += 1; // skip closing ```
      html.push(`<pre class="md-code-block"><code>${codeLines.join('\n')}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      html.push('<hr class="md-hr" />');
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(
        `<h${level} class="md-h${level}">${formatInline(headingMatch[2], options)}</h${level}>`
      );
      i += 1;
      continue;
    }

    // Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(trimmed);
      i += 2; // skip header and separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers
        .map((h) => `<th>${formatInline(h, options)}</th>`)
        .join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${headers
              .map((_h, idx) => `<td>${formatInline(r[idx] ?? '', options)}</td>`)
              .join('')}</tr>`
        )
        .join('')}</tbody>`;
      html.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      html.push(
        `<blockquote class="md-blockquote">${formatInline(
          quoteLines.join(' '),
          options
        )}</blockquote>`
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      html.push(
        `<ul class="md-list">${items
          .map((item) => `<li>${formatInline(item, options)}</li>`)
          .join('')}</ul>`
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      html.push(
        `<ol class="md-list">${items
          .map((item) => `<li>${formatInline(item, options)}</li>`)
          .join('')}</ol>`
      );
      continue;
    }

    // Paragraph (collect contiguous non-empty, non-block lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (
        !cur ||
        cur.startsWith('```') ||
        cur.startsWith('>') ||
        /^#{1,6}\s+/.test(cur) ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    html.push(`<p class="md-p">${formatInline(paraLines.join(' '), options)}</p>`);
  }

  return html.join('\n');
}
