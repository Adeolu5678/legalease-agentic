import { useEffect, useMemo, useRef, useState } from 'react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { IngestedFormatLabel } from '../lib/documentIngestor';
import { renderMarkdownToHtml } from '../lib/markdownRenderer';

export interface NativeDocumentViewerProps {
  format?: IngestedFormatLabel | null;
  originalBuffer?: ArrayBuffer;
  text: string;
  highlightPiiTokens?: boolean;
  onlyRedactedSections?: boolean;
  redactedOriginalValues?: string[];
  className?: string;
}

const PII_TOKEN_RE =
  /\[(?:PEM_KEY|API_SECRET|AWS_KEY|JWT|SSN|EIN|CARD|IBAN|EMAIL|PHONE|IPV4|IPV6|ADDRESS|CUSTOM|PERSON|ORG|CODENAME)_\d+\]/;

function normalizeForMatch(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function matchesRedactedValue(haystack: string, needles: string[]): boolean {
  if (needles.length === 0) return false;
  const normalizedHaystack = normalizeForMatch(haystack);
  if (!normalizedHaystack) return false;
  return needles.some((needle) => {
    const normalizedNeedle = normalizeForMatch(needle);
    return normalizedNeedle.length > 0 && normalizedHaystack.includes(normalizedNeedle);
  });
}

function PdfCanvasViewer({
  buffer,
  onlyRedactedSections = false,
  redactedOriginalValues = []
}: {
  buffer: ArrayBuffer;
  onlyRedactedSections?: boolean;
  redactedOriginalValues?: string[];
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [pageCount, setPageCount] = useState<number>(0);
  const [filterSummary, setFilterSummary] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!container) return;

    setLoading(true);
    setError(null);
    setFilterSummary(null);
    container.innerHTML = '';

    (async () => {
      try {
        const pdfjsLib = await import('pdfjs-dist');
        pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

        const loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(buffer.slice(0))
        });
        const pdf = await loadingTask.promise;
        if (cancelled) return;

        setPageCount(pdf.numPages);
        const dpr = Math.max(window.devicePixelRatio || 1, 2);
        const targetWidth = Math.min(Math.max(container.clientWidth - 24, 560), 860);

        let pagesToRender: number[] = [];
        if (onlyRedactedSections) {
          for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
            if (cancelled) return;
            const page = await pdf.getPage(pageNum);
            if (cancelled) return;
            const textContent = await page.getTextContent();
            const pageText = textContent.items
              .map((item) => ('str' in item ? item.str : ''))
              .join(' ');
            if (matchesRedactedValue(pageText, redactedOriginalValues)) {
              pagesToRender.push(pageNum);
            }
          }
          if (!cancelled) {
            setFilterSummary(
              pagesToRender.length > 0
                ? `Showing ${pagesToRender.length} affected page${pagesToRender.length === 1 ? '' : 's'} out of ${pdf.numPages}`
                : `No redacted PII items found across ${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}.`
            );
          }
        } else {
          pagesToRender = Array.from({ length: pdf.numPages }, (_, i) => i + 1);
        }

        for (const pageNum of pagesToRender) {
          if (cancelled) return;
          const page = await pdf.getPage(pageNum);
          if (cancelled) return;

          const baseViewport = page.getViewport({ scale: 1 });
          const scale = targetWidth / baseViewport.width;
          const viewport = page.getViewport({ scale: scale * dpr });

          const pageWrap = document.createElement('div');
          pageWrap.className = 'native-pdf-page';

          const label = document.createElement('div');
          label.className = 'native-pdf-page-label';
          label.textContent = `Page ${pageNum} of ${pdf.numPages}`;
          pageWrap.appendChild(label);

          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.style.width = '100%';
          canvas.style.height = 'auto';
          canvas.className = 'native-pdf-canvas';

          const ctx = canvas.getContext('2d');
          if (ctx) {
            await page.render({
              canvasContext: ctx,
              viewport
            } as Parameters<typeof page.render>[0]).promise;
          }

          pageWrap.appendChild(canvas);
          container.appendChild(pageWrap);
        }

        if (!cancelled) {
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Unable to render PDF pages.'
          );
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [buffer, onlyRedactedSections, redactedOriginalValues]);

  return (
    <div className="native-pdf-viewer">
      {filterSummary && <div className="native-doc-status">{filterSummary}</div>}
      {loading && (
        <div className="native-doc-status">
          Rendering PDF pages{pageCount > 0 ? ` (${pageCount})` : ''}…
        </div>
      )}
      {error && <div className="native-doc-error">{error}</div>}
      <div ref={containerRef} className="native-pdf-pages" />
    </div>
  );
}

function DocxHtmlViewer({
  buffer,
  onlyRedactedSections = false,
  redactedOriginalValues = []
}: {
  buffer: ArrayBuffer;
  onlyRedactedSections?: boolean;
  redactedOriginalValues?: string[];
}) {
  const [html, setHtml] = useState<string>('');
  const [filterSummary, setFilterSummary] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setFilterSummary(null);

    (async () => {
      try {
        const mammoth = await import('mammoth');
        const result = await mammoth.convertToHtml({
          arrayBuffer: buffer.slice(0)
        });
        if (!cancelled) {
          const rawHtml = result.value || '';
          if (onlyRedactedSections && typeof DOMParser !== 'undefined') {
            const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
            const children = Array.from(parsed.body.children);
            const totalSections = children.length;
            const affected = children.filter((el) =>
              matchesRedactedValue(el.textContent ?? '', redactedOriginalValues)
            );
            setFilterSummary(
              affected.length > 0
                ? `Showing ${affected.length} affected section${affected.length === 1 ? '' : 's'} out of ${totalSections}`
                : `No redacted PII items found across ${totalSections} section${totalSections === 1 ? '' : 's'}.`
            );
            setHtml(affected.map((el) => el.outerHTML).join(''));
          } else {
            setHtml(rawHtml);
          }
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Unable to render DOCX document.'
          );
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [buffer, onlyRedactedSections, redactedOriginalValues]);

  if (loading) {
    return <div className="native-doc-status">Rendering Word document…</div>;
  }
  if (error) {
    return <div className="native-doc-error">{error}</div>;
  }

  return (
    <>
      {filterSummary && <div className="native-doc-status">{filterSummary}</div>}
      <div
        className="native-docx-body"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </>
  );
}

export function NativeDocumentViewer({
  format,
  originalBuffer,
  text,
  highlightPiiTokens = false,
  onlyRedactedSections = false,
  redactedOriginalValues = [],
  className = ''
}: NativeDocumentViewerProps) {
  const { markdownHtml, mdFilterSummary } = useMemo(() => {
    if (format !== 'MD') return { markdownHtml: '', mdFilterSummary: null as string | null };
    if (!onlyRedactedSections) {
      return {
        markdownHtml: renderMarkdownToHtml(text, { highlightPiiTokens }),
        mdFilterSummary: null as string | null
      };
    }
    const sections = text.split(/\n{2,}/);
    const affected = sections.filter((section) => PII_TOKEN_RE.test(section));
    const summary =
      affected.length > 0
        ? `Showing ${affected.length} affected section${affected.length === 1 ? '' : 's'} out of ${sections.length}`
        : `No redacted PII items found across ${sections.length} section${sections.length === 1 ? '' : 's'}.`;
    return {
      markdownHtml: renderMarkdownToHtml(affected.join('\n\n'), { highlightPiiTokens }),
      mdFilterSummary: summary
    };
  }, [format, text, highlightPiiTokens, onlyRedactedSections]);

  if (format === 'PDF' && originalBuffer) {
    return (
      <div className={`native-doc-viewer ${className}`.trim()}>
        <PdfCanvasViewer
          buffer={originalBuffer}
          onlyRedactedSections={onlyRedactedSections}
          redactedOriginalValues={redactedOriginalValues}
        />
      </div>
    );
  }

  if (format === 'DOCX' && originalBuffer) {
    return (
      <div className={`native-doc-viewer ${className}`.trim()}>
        <DocxHtmlViewer
          buffer={originalBuffer}
          onlyRedactedSections={onlyRedactedSections}
          redactedOriginalValues={redactedOriginalValues}
        />
      </div>
    );
  }

  if (format === 'MD') {
    return (
      <div className={`native-doc-viewer ${className}`.trim()}>
        {mdFilterSummary && <div className="native-doc-status">{mdFilterSummary}</div>}
        <div
          className="native-md-body"
          dangerouslySetInnerHTML={{ __html: markdownHtml }}
        />
      </div>
    );
  }

  return (
    <div className={`native-doc-viewer ${className}`.trim()}>
      <pre className="native-plain-body">{text}</pre>
    </div>
  );
}
