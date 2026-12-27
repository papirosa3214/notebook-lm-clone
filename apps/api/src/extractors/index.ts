/**
 * Extract text from various file formats. All return markdown-ish text
 * (plain paragraphs separated by blank lines) — Ragflow's naive splitter
 * works best on flat text, so we keep it simple here.
 */

const PDF_PARSE_TIMEOUT_MS = 30_000;

export async function extractPdf(buffer: Buffer): Promise<string> {
  // The installed pdf-parse v2 has a named PDFParse class (not v1's default function).
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({data: new Uint8Array(buffer)});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('pdf-parse timeout')), PDF_PARSE_TIMEOUT_MS);
    });
    const parsed = await Promise.race([parser.getText(), timeout]);
    const text = normalizeText(parsed.text);
    if (!text) throw new Error('PDF has no extractable text; OCR is required');
    return text;
  } finally {
    if (timer) clearTimeout(timer);
    await parser.destroy();
  }
}

export async function extractDocx(buffer: Buffer): Promise<string> {
  const mammoth = (await import('mammoth')) as unknown as {
    extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>;
  };
  const { value } = await mammoth.extractRawText({ buffer });
  return normalizeText(value);
}

export async function extractPlainText(buffer: Buffer): Promise<string> {
  return normalizeText(buffer.toString('utf-8'));
}

function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')         // trailing spaces
    .replace(/\n{3,}/g, '\n\n')          // collapse blank lines
    .replace(/[ \t]{2,}/g, ' ')          // collapse runs of spaces
    .trim();
}
