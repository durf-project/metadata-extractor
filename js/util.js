// Small helpers shared by the extraction, reconciliation and export code.

export const DOI_RE = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;
export const HANDLE_RE = /(?:hdl\.handle\.net\/|\bhdl:\s*)(\d+(?:\.\d+)*\/[^\s"<>?#]+)/i;
export const ORCID_RE = /\b(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\b/g;

/** Bare, lower-case DOI without resolver prefix or trailing punctuation. */
export function normDoi(v) {
  if (!v) return null;
  const m = String(v).replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, '').match(DOI_RE);
  return m ? m[1].replace(/[.,;:)\]}>'"]+$/, '').toLowerCase() : null;
}

/** Bare, lower-case Handle ("prefix/suffix"). */
export function normHandle(v) {
  if (!v) return null;
  const s = String(v).trim();
  const m = s.match(HANDLE_RE) || s.match(/^(\d+(?:\.\d+)*\/\S+)$/);
  return m ? m[1].replace(/[.,;:)\]]+$/, '').toLowerCase() : null;
}

/** Title key, the same as the CRIS index builds: lower-case letters and digits only. */
export function titleKey(t) {
  return (t || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function words(t) {
  return (t || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .split(/[^a-z0-9]+/).filter(w => w.length > 1);
}

/** Title similarity 0..1: token overlap (Dice) blended with a character-bigram score. */
export function titleSimilarity(a, b) {
  const wa = words(a), wb = words(b);
  if (!wa.length || !wb.length) return 0;
  const sb = new Set(wb);
  const common = wa.filter(w => sb.has(w)).length;
  const dice = (2 * common) / (wa.length + wb.length);
  const bg = s => { const k = titleKey(s), out = new Map(); for (let i = 0; i < k.length - 1; i++) { const g = k.slice(i, i + 2); out.set(g, (out.get(g) || 0) + 1); } return out; };
  const ga = bg(a), gb = bg(b);
  let inter = 0, na = 0, nb = 0;
  for (const v of ga.values()) na += v;
  for (const v of gb.values()) nb += v;
  for (const [g, v] of ga) inter += Math.min(v, gb.get(g) || 0);
  const bigram = na + nb ? (2 * inter) / (na + nb) : 0;
  return Math.round((0.5 * dice + 0.5 * bigram) * 1000) / 1000;
}

export function surname(name) {
  if (!name) return '';
  const s = String(name).trim();
  if (s.includes(',')) return s.split(',')[0].trim();
  const parts = s.split(/\s+/);
  return parts[parts.length - 1];
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function download(name, text, type = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/** fetch() with a timeout; returns parsed JSON or throws. */
export async function getJson(url, { timeout = 15000, ...opts } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}
