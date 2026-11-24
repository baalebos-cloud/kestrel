import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractPdfTextFromBase64 } from './pdfExtractor.ts';

function buildMinimalPdfBase64(textLine: string): string {
  const safeText = textLine.replace(/[()\\]/g, '');
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${safeText}) Tj\nET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8').toString('base64');
}

describe('pdfExtractor', () => {
  it('extracts plain text cleanly from a base64 PDF resume', async () => {
    const sampleBase64 = buildMinimalPdfBase64('Jane Doe Senior MLOps Engineer Kubernetes AWS');
    const extracted = await extractPdfTextFromBase64(sampleBase64);
    assert.ok(extracted.includes('Jane Doe'));
    assert.ok(extracted.includes('MLOps Engineer'));
  });

  it('returns empty string for blank input', async () => {
    assert.equal(await extractPdfTextFromBase64('   '), '');
  });
});
