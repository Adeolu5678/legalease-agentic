import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { exportSignedPdf } from '../src/lib/pdfSigner';

// 1x1 transparent PNG
const ONE_BY_ONE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('pdfSigner', () => {
  it('stamps a transparent PNG signature and formatted date onto a PDF', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const rawBytes = await doc.save();

    const signedBytes = await exportSignedPdf({
      pdfBytes: rawBytes.buffer as ArrayBuffer,
      pageIndex: 0,
      placement: { x: 100, y: 120, width: 160, height: 42 },
      signatureDataUrl: ONE_BY_ONE_PNG_DATA_URL,
      formattedDate: '2026-11-29'
    });

    expect(signedBytes.byteLength).toBeGreaterThan(rawBytes.byteLength);
    const header = new TextDecoder().decode(signedBytes.slice(0, 5));
    expect(header).toBe('%PDF-');

    const reloaded = await PDFDocument.load(signedBytes);
    expect(reloaded.getPageCount()).toBe(1);
  });
});
