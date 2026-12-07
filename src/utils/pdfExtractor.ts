import { extractText } from 'unpdf';

/**
 * Extracts readable plain text from a base64-encoded PDF file on the server
 * so Groq / OpenAI text models can parse uploaded PDF resumes and job descriptions
 * whenever Gemini is unavailable or in cooldown.
 */
export async function extractPdfTextFromBase64(base64Data: string): Promise<string> {
  const cleaned = base64Data.includes(',')
    ? base64Data.slice(base64Data.indexOf(',') + 1)
    : base64Data;
  const trimmed = cleaned.trim();
  if (!trimmed) return '';

  const buffer = Buffer.from(trimmed, 'base64');
  if (buffer.byteLength === 0) return '';

  const { text } = await extractText(new Uint8Array(buffer), { mergePages: true });
  const normalizedText = Array.isArray(text) ? text.join('\n') : String(text || '');
  return normalizedText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 14000);
}
