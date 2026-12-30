/** Checks the parts of a sentence that are easy to get wrong and easy to check: numbers, dates, emails and links.
 *  It does not prove that a sentence is true. The test set covers meaning. */
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const D1 = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTHS})[a-z]*`, "gi");
const D2 = new RegExp(`\\b(${MONTHS})[a-z]*\\.?\\s+(\\d{1,2})(?!\\d)`, "gi");
const norm = (s: string) => s.toLowerCase().replace(/(\d),(?=\d)/g, "$1").replace(/[–—]/g, "-");

export function specifics(text: string) {
  const s = norm(text);
  const dates = new Set<string>();
  let rest = s.replace(D1, (_, d, m) => (dates.add(`${+d} ${m}`), " ")).replace(D2, (_, m, d) => (dates.add(`${+d} ${m}`), " "));
  const links = new Set<string>();
  rest = rest.replace(/\b[\w.+-]+@[\w-]+\.[\w.]*\w|\b(?:https?:\/\/)?(?:[\w-]+\.)+(?:com|in|ai|org|io|gle|co)\b(?:\/[^\s)\],]*)?/g, (m) => (links.add(m.replace(/^https?:\/\//, "").replace(/[/.]+$/, "")), " "));
  const numbers = new Set((rest.match(/\d+(?:\.\d+)?/g) ?? []).map(String));
  return { dates, links, numbers };
}
export function unsupported(sentence: string, evidence: string): string[] {
  const s = specifics(sentence.replace(/^\s*(?:\d+[.)]|[-*])\s+/, "")), raw = norm(evidence), e = specifics(evidence);
  const numbersInEvidence = new Set(raw.match(/\d+(?:\.\d+)?/g) ?? []);
  return [
    ...[...s.dates].filter((d) => !e.dates.has(d)),
    ...[...s.links].filter((l) => !raw.includes(l)),
    ...[...s.numbers].filter((n) => !numbersInEvidence.has(n)),
  ];
}
/** Splits streamed text into complete sentences or lines. Keeps "Rs. 5" and "3.1" together. */
export class SentenceBuffer {
  private buf = "";
  push(t: string): string[] {
    this.buf += t;
    const out: string[] = [];
    for (;;) {
      const m = /^[\s\S]*?(?:\n+|(?<!\b(?:rs|mr|ms|dr|e\.g|i\.e|vs|no))[.!?]["')\]]*(?:\s*\[[a-z0-9, -]+\])*(?=\s+[^\s\[]))\s*/i.exec(this.buf);
      if (!m || !m[0]) return out;
      out.push(m[0]);
      this.buf = this.buf.slice(m[0].length);
    }
  }
  end(): string[] { const r = this.buf; this.buf = ""; return r.trim() ? [r] : []; }
}
const CITE = /\s*\[((?:kb|guide|added)-[a-z0-9-]+(?:\s*,\s*(?:kb|guide|added)-[a-z0-9-]+)*)\]/g;
export function takeCitations(s: string) {
  const keys: string[] = [];
  const text = s.replace(CITE, (_, k: string) => (keys.push(...k.split(",").map((x) => x.trim())), "")).replace(/(?:\s*,)+\s*(?=[.!?])/g, "").replace(/([^\s.])[ \t]+(?=[.!?](?:\s|$))/g, "$1");
  return { text, keys };
}
