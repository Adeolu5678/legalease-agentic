import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export interface PdfBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PdfFieldKind =
  | 'signature'
  | 'date'
  | 'name'
  | 'email'
  | 'phone'
  | 'company'
  | 'title'
  | 'address';

export interface SignatureCandidate extends PdfBox {
  id: string;
  pageIndex: number;
  label: string;
  kind: PdfFieldKind;
}

export interface PdfFieldPlacement {
  kind: PdfFieldKind;
  pageIndex: number;
  box: PdfBox;
  textValue?: string;
}

export interface ExportSignedPdfOptions {
  pdfBytes: ArrayBuffer;
  pageIndex?: number;
  placement?: PdfBox;
  signatureDataUrl: string | null;
  formattedDate?: string;
  datePlacement?: PdfBox;
  fields?: PdfFieldPlacement[];
}

interface TextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

const SIGNATURE_LABEL_RE =
  /^(?:authorized\s+signature|customer\s+signature|client\s+signature|signature|signed\s+by|sign\s+here|by|subscriber)\b/i;
const DATE_LABEL_RE = /^(?:date\s+signed|dated|date)\b/i;
const NAME_LABEL_RE = /^(?:printed\s+name|print\s+name|full\s+name|name)\b/i;
const EMAIL_LABEL_RE = /^(?:e-?mail\s+address|e-?mail)\b/i;
const PHONE_LABEL_RE = /^(?:telephone|phone\s*(?:number|no\.?)?|tel\.?|mobile|cell\s*(?:phone|number)?)\b/i;
const COMPANY_LABEL_RE = /^(?:company\s*(?:name)?|organization|organisation|entity|firm|business\s+name)\b/i;
const TITLE_LABEL_RE = /^(?:job\s+title|title|position|capacity)\b/i;
const ADDRESS_LABEL_RE = /^(?:street\s+address|mailing\s+address|billing\s+address|address)\b/i;

const BLANK_LINE_RE = /[_.\-\u2014\u2013]{3,}/;

function classifyCandidateKind(text: string): PdfFieldKind | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 80) return null;

  // Must either end with ':' / blank line, or be a standalone label (no trailing prose)
  const colonIdx = trimmed.indexOf(':');
  const hasBlankLine = BLANK_LINE_RE.test(trimmed);

  if (colonIdx !== -1) {
    const afterColon = trimmed.slice(colonIdx + 1).trim();
    // Skip already-filled fields like "NAME: Ron Squarer" or "TITLE: Chief Executive Officer"
    if (afterColon && !/^[_.\-\s\u2014\u2013]+$/.test(afterColon)) {
      return null;
    }
  } else if (!hasBlankLine) {
    // Standalone label without colon or blank line: must match the whole string
    const withoutPunct = trimmed.replace(/[:\s]+$/, '');
    if (withoutPunct.split(/\s+/).length > 3) return null;
  }

  if (SIGNATURE_LABEL_RE.test(trimmed)) return 'signature';
  if (EMAIL_LABEL_RE.test(trimmed)) return 'email';
  if (PHONE_LABEL_RE.test(trimmed)) return 'phone';
  if (COMPANY_LABEL_RE.test(trimmed)) return 'company';
  if (TITLE_LABEL_RE.test(trimmed)) return 'title';
  if (ADDRESS_LABEL_RE.test(trimmed)) {
    // Require either a trailing colon or an explicit blank line for address labels
    // so standalone "Address" headings/prose aren't flagged.
    if (colonIdx === -1 && !hasBlankLine) return null;
    return 'address';
  }
  if (DATE_LABEL_RE.test(trimmed)) return 'date';
  if (NAME_LABEL_RE.test(trimmed)) return 'name';
  return null;
}

export async function detectSignatureCandidates(
  pdfBytes: ArrayBuffer
): Promise<SignatureCandidate[]> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes.slice(0))
  });
  const pdf = await loadingTask.promise;
  const candidates: SignatureCandidate[] = [];

  try {
    for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex += 1) {
      const page = await pdf.getPage(pageIndex + 1);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const items = textContent.items as TextItemLike[];

      items.forEach((item, idx) => {
        const str = (item.str || '').trim();
        if (!str) return;
        const kind = classifyCandidateKind(str);
        if (!kind) return;

        const transform = item.transform || [1, 0, 0, 1, 72, 120];
        const x = Number(transform[4]) || 72;
        const y = Number(transform[5]) || 120;
        const labelWidth = Number(item.width) || 60;
        const itemHeight = Math.max(8, Number(item.height) || 10);

        const blankMatch = BLANK_LINE_RE.exec(str);

        if (kind === 'address' && !blankMatch) {
          // Skip if another text item on the same line already provides a non-blank value
          const hasFilledValueOnLine = items.some((other, otherIdx) => {
            if (otherIdx === idx) return false;
            const otherStr = (other.str || '').trim();
            if (!otherStr || /^[_.\-\s\u2014\u2013]+$/.test(otherStr)) return false;
            const ot = other.transform || [1, 0, 0, 1, 0, 0];
            const ox = Number(ot[4]) || 0;
            const oy = Number(ot[5]) || 0;
            return Math.abs(oy - y) <= 6 && ox > x + labelWidth - 2 && ox < x + labelWidth + 120;
          });
          if (hasFilledValueOnLine) return;

          // Only treat bare "Address:" as fillable if this page has a signature-like label
          const pageHasSignature = items.some((other) => {
            const otherStr = (other.str || '').trim();
            return SIGNATURE_LABEL_RE.test(otherStr);
          });
          if (!pageHasSignature) return;
        }
        let rawBoxX = x + labelWidth + 8;
        let boxWidth = kind === 'signature' ? 160 : 120;

        if (blankMatch && str.length > 0) {
          const prefixRatio = blankMatch.index / str.length;
          const blankRatio = blankMatch[0].length / str.length;
          const prefixWidth = labelWidth * prefixRatio;
          const blankWidth = labelWidth * blankRatio;
          rawBoxX = x + prefixWidth + 2;
          boxWidth =
            kind === 'signature'
              ? Math.min(Math.max(90, Math.round(blankWidth)), 240)
              : Math.min(Math.max(80, Math.round(blankWidth)), 200);
        }

        const boxHeight =
          kind === 'signature'
            ? Math.min(42, Math.max(24, Math.round(itemHeight * 3.2)))
            : Math.min(22, Math.max(14, Math.round(itemHeight * 1.6)));
        const clampedX = Math.min(
          Math.max(24, rawBoxX),
          Math.max(24, viewport.width - boxWidth - 24)
        );
        const clampedY = Math.min(
          Math.max(24, y - 4),
          Math.max(24, viewport.height - boxHeight - 24)
        );

        candidates.push({
          id: `p${pageIndex}-${idx}-${kind}`,
          pageIndex,
          label: `Page ${pageIndex + 1}: ${str.slice(0, 48)}`,
          kind,
          x: clampedX,
          y: clampedY,
          width: boxWidth,
          height: boxHeight
        });
      });
    }
  } finally {
    void loadingTask.destroy();
  }

  return candidates;
}

export interface PdfTextItemBox {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfPageLayout {
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  items: PdfTextItemBox[];
}

const VALID_FIELD_KINDS = new Set<PdfFieldKind>([
  'signature',
  'date',
  'name',
  'email',
  'phone',
  'company',
  'title',
  'address'
]);

export function parseAiDetectedFields(
  rawJson: string,
  pageDimensions: Map<number, { pageWidth: number; pageHeight: number }>
): SignatureCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { fields?: unknown }).fields)
  ) {
    return [];
  }

  const rawFields = (parsed as { fields: unknown[] }).fields;
  const results: SignatureCandidate[] = [];

  rawFields.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    if (typeof kind !== 'string' || !VALID_FIELD_KINDS.has(kind as PdfFieldKind)) {
      return;
    }

    const pageIndex = Number(item.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return;

    const dims = pageDimensions.get(pageIndex);
    if (!dims) return;

    const rawWidth = Number(item.width);
    const rawHeight = Number(item.height);
    const rawX = Number(item.x);
    const rawY = Number(item.y);
    if (
      !Number.isFinite(rawWidth) ||
      !Number.isFinite(rawHeight) ||
      !Number.isFinite(rawX) ||
      !Number.isFinite(rawY)
    ) {
      return;
    }

    const minW = kind === 'signature' ? 80 : 60;
    const maxW = Math.max(minW, dims.pageWidth - 48);
    const width = Math.min(Math.max(minW, Math.round(rawWidth)), maxW);

    const minH = kind === 'signature' ? 22 : 14;
    const maxH = kind === 'signature' ? 64 : 32;
    const height = Math.min(Math.max(minH, Math.round(rawHeight)), maxH);

    const x = Math.min(
      Math.max(24, Math.round(rawX)),
      Math.max(24, dims.pageWidth - width - 24)
    );
    const y = Math.min(
      Math.max(24, Math.round(rawY)),
      Math.max(24, dims.pageHeight - height - 24)
    );

    const label =
      typeof item.label === 'string' && item.label.trim().length > 0
        ? item.label.trim().slice(0, 64)
        : `Page ${pageIndex + 1}: ${kind}`;

    results.push({
      id: `ai-p${pageIndex}-${idx}-${kind}`,
      pageIndex,
      label,
      kind: kind as PdfFieldKind,
      x,
      y,
      width,
      height
    });
  });

  return results;
}

export async function detectSignatureFieldsWithAI(
  pdfBytes: ArrayBuffer,
  generateJson: (prompt: string) => Promise<string>
): Promise<SignatureCandidate[]> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes.slice(0))
  });
  const pdf = await loadingTask.promise;

  const pageLayouts: PdfPageLayout[] = [];
  const pageDimensions = new Map<number, { pageWidth: number; pageHeight: number }>();

  try {
    const candidatePageIndices = new Set<number>();
    const baseline = await detectSignatureCandidates(pdfBytes);
    for (const c of baseline) {
      candidatePageIndices.add(c.pageIndex);
    }

    // Always include the last 2 pages (common signature block location) if not already included
    for (let p = Math.max(0, pdf.numPages - 2); p < pdf.numPages; p += 1) {
      candidatePageIndices.add(p);
    }

    const sortedPages = Array.from(candidatePageIndices)
      .sort((a, b) => a - b)
      .slice(0, 6);

    for (const pageIndex of sortedPages) {
      const page = await pdf.getPage(pageIndex + 1);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const rawItems = textContent.items as TextItemLike[];

      const items: PdfTextItemBox[] = [];
      for (const item of rawItems) {
        const text = (item.str || '').trim();
        if (!text) continue;
        const transform = item.transform || [1, 0, 0, 1, 72, 120];
        items.push({
          text,
          x: Math.round((Number(transform[4]) || 0) * 10) / 10,
          y: Math.round((Number(transform[5]) || 0) * 10) / 10,
          width: Math.round((Number(item.width) || 0) * 10) / 10,
          height: Math.round(Math.max(8, Number(item.height) || 10) * 10) / 10
        });
      }

      if (items.length > 0) {
        const pageWidth = Math.round(viewport.width);
        const pageHeight = Math.round(viewport.height);
        pageDimensions.set(pageIndex, { pageWidth, pageHeight });
        pageLayouts.push({
          pageIndex,
          pageWidth,
          pageHeight,
          items
        });
      }
    }
  } finally {
    void loadingTask.destroy();
  }

  if (pageLayouts.length === 0) {
    return [];
  }

  const prompt = [
    'You are a PDF form-field layout detector. Given text items and their bounding boxes in PDF points (origin bottom-left), identify all fillable fields.',
    'Allowed field kinds: signature, date, name, email, phone, company, title, address.',
    'Rules:',
    '1. Only return fields that are genuinely blank/fillable (skip already-filled values like "NAME: John Doe").',
    '2. Compute exact, proportional (x, y, width, height) boxes in PDF points placed cleanly after the label or over the blank line/space, without overlapping the label text.',
    '3. Keep all boxes inside [24, pageWidth - 24] horizontally and [24, pageHeight - 24] vertically.',
    '4. Size signature boxes generously (e.g. width 130-220, height 26-42) and text fields proportionally (e.g. width 100-200, height 16-22).',
    '',
    'Pages JSON:',
    JSON.stringify(pageLayouts)
  ].join('\n');

  const rawJson = await generateJson(prompt);
  return parseAiDetectedFields(rawJson, pageDimensions);
}

function boxesOverlapOrNear(a: SignatureCandidate, b: SignatureCandidate): boolean {
  if (a.pageIndex !== b.pageIndex) return false;
  const padX = 80;
  const padY = 24;
  const aLeft = a.x - padX;
  const aRight = a.x + a.width + padX;
  const aBottom = a.y - padY;
  const aTop = a.y + a.height + padY;

  const bLeft = b.x;
  const bRight = b.x + b.width;
  const bBottom = b.y;
  const bTop = b.y + b.height;

  return aLeft <= bRight && aRight >= bLeft && aBottom <= bTop && aTop >= bBottom;
}

export function mergeDetectedFields(
  baseline: SignatureCandidate[],
  aiFields: SignatureCandidate[]
): SignatureCandidate[] {
  if (baseline.length === 0) return aiFields;
  if (aiFields.length === 0) return baseline;

  const merged = [...baseline];
  for (const aiField of aiFields) {
    const matchesExisting = merged.some((existing) =>
      boxesOverlapOrNear(existing, aiField)
    );
    if (!matchesExisting) {
      merged.push(aiField);
    }
  }
  return merged;
}

function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const parts = dataUrl.split(',');
  const base64 = parts.length > 1 ? parts[1] : parts[0];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function exportSignedPdf(
  options: ExportSignedPdfOptions
): Promise<Uint8Array> {
  const {
    pdfBytes,
    pageIndex = 0,
    placement,
    signatureDataUrl,
    formattedDate,
    datePlacement,
    fields
  } = options;

  const pdfDoc = await PDFDocument.load(pdfBytes.slice(0));
  const pages = pdfDoc.getPages();
  if (pages.length === 0) {
    throw new Error('The PDF document has no pages.');
  }

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pngImage = signatureDataUrl
    ? await pdfDoc.embedPng(dataUrlToUint8Array(signatureDataUrl))
    : null;

  if (fields && fields.length > 0) {
    for (const field of fields) {
      const targetIndex = Math.min(Math.max(0, field.pageIndex), pages.length - 1);
      const page = pages[targetIndex];
      if (field.kind === 'signature') {
        if (!pngImage) continue;
        const boxWidth = Math.max(24, field.box.width);
        const boxHeight = Math.max(16, field.box.height);
        const scale = Math.min(
          boxWidth / pngImage.width,
          boxHeight / pngImage.height
        );
        const drawWidth = pngImage.width * scale;
        const drawHeight = pngImage.height * scale;
        const drawX = field.box.x + (boxWidth - drawWidth) / 2;
        const drawY = field.box.y + (boxHeight - drawHeight) / 2;
        page.drawImage(pngImage, {
          x: drawX,
          y: drawY,
          width: drawWidth,
          height: drawHeight
        });
      } else if (field.textValue && field.textValue.trim()) {
        const fontSize = Math.min(11, Math.max(8, field.box.height * 0.55));
        page.drawText(field.textValue.trim(), {
          x: field.box.x + 2,
          y: field.box.y + Math.max(3, (field.box.height - fontSize) / 2),
          size: fontSize,
          font,
          color: rgb(0.12, 0.14, 0.18)
        });
      }
    }
    return pdfDoc.save();
  }

  if (!placement || !pngImage) {
    throw new Error('A signature and placement box are required.');
  }

  const targetIndex = Math.min(Math.max(0, pageIndex), pages.length - 1);
  const page = pages[targetIndex];
  const boxWidth = Math.max(24, placement.width);
  const boxHeight = Math.max(16, placement.height);

  // Preserve signature aspect ratio inside the target box
  const scale = Math.min(
    boxWidth / pngImage.width,
    boxHeight / pngImage.height
  );
  const drawWidth = pngImage.width * scale;
  const drawHeight = pngImage.height * scale;
  const drawX = placement.x + (boxWidth - drawWidth) / 2;
  const drawY = placement.y + (boxHeight - drawHeight) / 2;

  page.drawImage(pngImage, {
    x: drawX,
    y: drawY,
    width: drawWidth,
    height: drawHeight
  });

  if (formattedDate && formattedDate.trim()) {
    const fontSize = 10;
    const dateX = datePlacement ? datePlacement.x : placement.x;
    const dateY = datePlacement
      ? datePlacement.y + 4
      : Math.max(14, placement.y - 14);

    page.drawText(formattedDate.trim(), {
      x: dateX,
      y: dateY,
      size: fontSize,
      font,
      color: rgb(0.12, 0.14, 0.18)
    });
  }

  return pdfDoc.save();
}

export function triggerPdfDownload(
  bytes: Uint8Array,
  originalFilename: string
): void {
  const baseName = originalFilename.replace(/\.pdf$/i, '').replace(/ - Signed$/i, '');
  const downloadName = `${baseName} - Signed.pdf`;
  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/pdf'
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = downloadName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
