// Extraction: turn a PDF into one metadata record.
//
// Two engines:
//  - "browser": pdf.js in this page. Reads the PDF's own metadata (Info, XMP) and the text of the
//    first pages, with heuristics for title (largest font on page 1), authors, abstract, keywords,
//    identifiers and affiliations. Nothing leaves the browser.
//  - "bibr":    a bibr server (`bibr serve`, https://bibr.org) on this machine or in your network.
//    Local models (fast) or an LLM such as the SURF AI Hub (full) read title, authors with ORCID,
//    affiliations with ROR, funding and the reference list.
//
// Both return the same record shape (see emptyRecord).

import * as pdfjs from '../lib/pdfjs/pdf.min.mjs';
import { DOI_RE, HANDLE_RE, ORCID_RE, normDoi, normHandle } from './util.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../lib/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

export function emptyRecord(file) {
  return {
    file: file.name, size: file.size, engine: null,
    title: null, authors: [], affiliations: [], doi: null, handle: null, year: null,
    journal: null, volume: null, issue: null, first_page: null, last_page: null, issn: null, publisher: null,
    abstract: null, keywords: [], language: null, license: null, funding: [], references: [],
    source: {},          // field -> where it came from
    warnings: [],
  };
}

// ------------------------------------------------------------------ browser engine (pdf.js)

const AFFIL_RE = /\b(universit\w*|universiteit|hogeschool|institut\w*|instituut|college|hospital|ziekenhuis|medical cent(er|re)|umc|academy|academie|school of|faculty|faculteit|department|departement|laborator\w*|centre for|center for|KNAW|NWO|TNO)\b/i;
const FUNDING_RE = /\b(funded by|funding|grant (no\.?|number)?|supported by|financed by|financial support|acknowledge[sd]? (the )?(support|funding))\b/i;
const STOP_HEAD_RE = /^(abstract|summary|samenvatting|keywords?|key words|trefwoorden|introduction|inleiding|1\.?\s+introduction|contents|table of contents)\b/i;

async function pdfText(pdf, maxPages) {
  const pages = [];
  for (let p = 1; p <= Math.min(pdf.numPages, maxPages); p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const vh = page.getViewport({ scale: 1 }).height;
    // group text items into lines by their baseline, keeping the font size
    const lines = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) { if (it.hasEOL && lines.length) lines[lines.length - 1].eol = true; continue; }
      const size = Math.round(Math.hypot(it.transform[2], it.transform[3]) * 10) / 10;
      const y = vh - it.transform[5];
      const last = lines[lines.length - 1];
      if (last && !last.eol && Math.abs(last.y - y) < Math.max(2, size * 0.4)) {
        last.text += (last.text.endsWith(' ') || it.str.startsWith(' ') ? '' : ' ') + it.str;
        last.size = Math.max(last.size, size);
      } else {
        lines.push({ text: it.str, size, y, page: p });
      }
      if (it.hasEOL) lines[lines.length - 1].eol = true;
    }
    lines.forEach(l => { l.text = l.text.replace(/\s+/g, ' ').trim(); });
    pages.push({ lines: lines.filter(l => l.text), height: vh });
  }
  return pages;
}

function splitAuthors(line) {
  return line
    .replace(/[\d*†‡§¶∗,]+(?=\s|$|,)/g, m => (m.includes(',') ? ',' : ' '))
    .split(/\s*(?:,|;|\band\b|\ben\b|&)\s*/i)
    .map(s => s.replace(/\s+/g, ' ').replace(/^[^A-Za-zÀ-ž]+|[^A-Za-zÀ-ž.]+$/g, '').trim())
    .filter(s => s.split(' ').length >= 2 && s.split(' ').length <= 5 && /^[A-ZÀ-Ž]/.test(s) && !AFFIL_RE.test(s));
}

function looksLikeAuthorLine(t) {
  if (t.length > 300 || AFFIL_RE.test(t) || /@|https?:|www\.|doi/i.test(t)) return false;
  const names = splitAuthors(t);
  return names.length > 0 && names.join(' ').length > t.replace(/[^A-Za-zÀ-ž ]/g, '').length * 0.6;
}

function parseXmp(xml) {
  if (!xml) return {};
  const pick = re => { const m = xml.match(re); return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : null; };
  return {
    title: pick(/<dc:title>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/i),
    doi: normDoi(pick(/<prism:doi>([\s\S]*?)<\/prism:doi>/i) || pick(/<dc:identifier>([\s\S]*?)<\/dc:identifier>/i) || pick(/<pdfx:doi>([\s\S]*?)<\/pdfx:doi>/i)),
    creators: (xml.match(/<dc:creator>[\s\S]*?<\/dc:creator>/i)?.[0].match(/<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/gi) || [])
      .map(s => s.replace(/<[^>]+>/g, '').trim()).filter(Boolean),
    journal: pick(/<prism:publicationName>([\s\S]*?)<\/prism:publicationName>/i),
    issn: pick(/<prism:issn>([\s\S]*?)<\/prism:issn>/i),
    year: (pick(/<prism:coverDate>([\s\S]*?)<\/prism:coverDate>/i) || '').slice(0, 4) || null,
  };
}

export async function extractInBrowser(file, opts) {
  const rec = emptyRecord(file);
  rec.engine = 'browser (pdf.js)';
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const set = (field, value, src) => { if (value && (Array.isArray(value) ? value.length : true) && !rec[field]?.length) { rec[field] = value; rec.source[field] = src; } };

  // 1. the PDF's own metadata
  const meta = await pdf.getMetadata().catch(() => ({}));
  const info = meta.info || {};
  const xmp = parseXmp(meta.metadata?.getRaw?.());
  const pages = await pdfText(pdf, Math.max(1, opts.maxPages || 2));
  const first = pages[0]?.lines || [];
  const allText = pages.map(p => p.lines.map(l => l.text).join('\n')).join('\n');

  // 2. title: the largest text in the top part of page 1, consecutive lines of that size
  const top = first.filter(l => l.y < (pages[0]?.height || 800) * 0.6 && l.text.length > 3 && !/^(doi|https?:|www\.|©|received|accepted|published)/i.test(l.text));
  if (top.length) {
    const max = Math.max(...top.map(l => l.size));
    const idx = first.findIndex(l => top.includes(l) && l.size === max);
    const parts = [];
    for (let i = idx; i < first.length && Math.abs(first[i].size - max) < 0.6 && parts.length < 5; i++) parts.push(first[i].text);
    const t = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (t.length >= 10 && max > Math.min(...first.map(l => l.size)) + 1) set('title', t, 'text (largest font, page 1)');
    // 3. authors: the lines right under the title, before affiliations or the abstract
    const after = first.slice(idx + parts.length, idx + parts.length + 8);
    for (const l of after) {
      if (STOP_HEAD_RE.test(l.text) || AFFIL_RE.test(l.text)) break;
      if (looksLikeAuthorLine(l.text)) rec.authors.push(...splitAuthors(l.text).map(name => ({ name })));
      else if (rec.authors.length) break;
    }
    if (rec.authors.length) rec.source.authors = 'text (lines under the title)';
  }
  set('title', (xmp.title || info.Title || '').trim().length > 10 ? (xmp.title || info.Title).trim() : null, 'PDF metadata');
  if (!rec.authors.length) {
    const names = xmp.creators.length ? xmp.creators : (info.Author ? info.Author.split(/\s*(?:;|,\s*(?=[A-Z][a-z]+ [A-Z])|\band\b)\s*/) : []);
    if (names.length) { rec.authors = names.filter(Boolean).map(name => ({ name: name.trim() })); rec.source.authors = 'PDF metadata'; }
  }

  // 4. identifiers: DOI from metadata or page 1 (not from the reference list), Handle, ORCID iDs
  const page1 = first.map(l => l.text).join('\n');
  set('doi', xmp.doi || normDoi(info.Subject?.match(DOI_RE)?.[1]) || null, 'PDF metadata');
  set('doi', normDoi(page1.match(/(?:doi(?:\.org)?[:/\s]+)(10\.\d{4,9}\/\S+)/i)?.[1] || page1.match(DOI_RE)?.[1]), 'text (page 1)');
  set('handle', normHandle(allText.match(HANDLE_RE)?.[0]), 'text');
  const orcids = [...new Set([...allText.matchAll(ORCID_RE)].map(m => m[1]))];
  if (orcids.length) {
    rec.orcids_found = orcids;
    if (orcids.length === 1 && rec.authors.length === 1) rec.authors[0].orcid = orcids[0];
  }

  // 5. year, journal, ISSN
  set('year', xmp.year || page1.match(/(?:©|\(c\)|copyright|published[^0-9]{0,30}|accepted[^0-9]{0,30})\s*((?:19|20)\d{2})/i)?.[1] || null, 'text (page 1)');
  set('journal', xmp.journal || null, 'PDF metadata');
  set('issn', xmp.issn || page1.match(/\bISSN[:\s]*(\d{4}-\d{3}[\dX])/i)?.[1] || null, 'text (page 1)');

  // 6. abstract and keywords
  const flat = allText.replace(/-\n(?=[a-z])/g, '').replace(/\n/g, ' ');
  const abs = flat.match(/\b(?:abstract|summary|samenvatting)\b[\s.:—–-]*(.{80,3000}?)(?=\s(?:keywords?|key words|trefwoorden|jel classification|1\.?\s+introduction|introduction|inleiding)\b|$)/i);
  set('abstract', abs ? abs[1].trim() : null, 'text (after "Abstract")');
  const kw = flat.match(/\b(?:keywords?|key words|trefwoorden)\b\s*[:—–-]?\s*(.{3,300}?)(?=\s(?:1\.?\s+introduction|introduction|abstract|jel|©|\d\.\s)|$)/i);
  if (kw) set('keywords', kw[1].split(/\s*[;,·•|]\s*/).map(s => s.trim()).filter(s => s && s.length < 60).slice(0, 12), 'text (after "Keywords")');

  // 7. affiliations (page 1) and funding statements (any page read)
  const affs = [...new Set(first.filter(l => AFFIL_RE.test(l.text) && l.text.length < 250 && !STOP_HEAD_RE.test(l.text)).map(l => l.text.replace(/^[\d*†‡§¶a-z]\s*/, '')))];
  if (affs.length) { rec.affiliations = affs.slice(0, 8).map(text => ({ text })); rec.source.affiliations = 'text (page 1)'; }
  const fund = flat.match(new RegExp('[^.]*' + FUNDING_RE.source + '[^.]*\\.', 'i'));
  if (fund) { rec.funding = [{ funder: null, statement: fund[0].trim() }]; rec.source.funding = 'text (funding statement)'; }

  Object.defineProperty(rec, '_text', { value: allText, enumerable: false });   // for the LLM check, not exported
  rec.pages = pdf.numPages;
  rec.text_layer = allText.trim().length > 200;
  if (!rec.text_layer) rec.warnings.push('Little or no text layer: probably a scanned PDF. Use bibr with OCR.');
  if (opts.references) rec.warnings.push('References are read by bibr only; the browser engine skips them.');
  await pdf.destroy();
  return rec;
}

// ------------------------------------------------------------------ bibr engine (bibr serve)

export async function bibrHealth(base) {
  try {
    const r = await fetch(base.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(2500) });
    return r.ok;
  } catch { return false; }
}

export async function extractWithBibr(file, opts) {
  const form = new FormData();
  form.append('file', file, file.name);
  form.append('mode', opts.bibrMode || 'auto');
  form.append('refs', opts.references ? 'ner' : 'off');
  if (opts.crossref) form.append('crossref', 'true');
  if (opts.maxPages && opts.maxPagesForBibr) form.append('end_page', String(opts.maxPages));
  const headers = opts.bibrKey ? { Authorization: 'Bearer ' + opts.bibrKey } : {};
  const r = await fetch(opts.bibrUrl.replace(/\/$/, '') + '/papers/extract', { method: 'POST', body: form, headers });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('bibr: ' + (body.detail || r.status + ' ' + r.statusText));
  return fromBibr(file, body.paper || body);
}

/** Map bibr's export (schema 12.x: metadata, author, affiliation, funding, bib, *_match) to a record. */
export function fromBibr(file, p) {
  const rec = emptyRecord(file);
  const m = p.metadata || {};
  rec.engine = 'bibr' + (p.extraction?.mode ? ' (' + p.extraction.mode + ')' : '');
  for (const f of ['title', 'abstract', 'journal', 'volume', 'issue', 'first_page', 'last_page', 'issn', 'publisher', 'language', 'license']) {
    if (m[f]) { rec[f] = m[f]; rec.source[f] = 'bibr'; }
  }
  rec.keywords = m.keywords || [];
  rec.doi = normDoi(m.doi); if (rec.doi) rec.source.doi = 'bibr';
  rec.year = (m.published || '').slice(0, 4) || null; if (rec.year) rec.source.year = 'bibr';
  const affs = (p.affiliation || []).map(a => ({ id: a.affiliation_id, text: a.text, institution: a.institution, country: a.country }));
  for (const am of p.affiliation_match || []) {
    const a = affs.find(x => x.id === am.affiliation_id);
    if (a && (!a.ror_score || am.score > a.ror_score)) Object.assign(a, { ror: am.service_id, ror_name: am.name, ror_score: am.score, ror_source: 'bibr' });
  }
  rec.affiliations = affs;
  rec.authors = (p.author || []).map(a => ({
    given: a.given, family: a.family, name: a.literal || [a.given, a.family].filter(Boolean).join(' '),
    orcid: a.orcid || null, email: a.email || null, corresponding: !!a.corresponding,
    affiliations: affs.filter(x => (p.affiliation || []).find(y => y.affiliation_id === x.id)?.author_ids?.includes(a.author_id)).map(x => x.id),
  }));
  rec.funding = (p.funding || []).map(f => ({ funder: f.funder, award_ids: f.award_ids || [] }));
  rec.references = (p.bib || []).map(b => ({ title: b.title, authors: b.authors, year: b.year, container: b.container, doi: normDoi(b.doi), type: b.bib_type }));
  rec.bibr_matches = (p.metadata_match || []).map(x => ({ service: x.service, id: x.service_id, doi: x.doi, title: x.title, score: x.score }));
  for (const f of ['authors', 'affiliations', 'funding', 'references', 'keywords']) if (rec[f].length) rec.source[f] = 'bibr';
  rec.warnings = (p.extraction?.warnings || []).map(w => w.message || w.code).filter(Boolean).slice(0, 5);
  return rec;
}

// ------------------------------------------------------------------ an LLM, called from this page

/**
 * Let an OpenAI-compatible LLM read the first pages and return the metadata as JSON. Works only with
 * providers that accept calls from web pages (CORS), for example a local LM Studio or Ollama.
 * The SURF AI Hub does not (yet): use it through bibr instead.
 */
export async function llmExtract(rec, text, llm) {
  const url = llm.baseUrl.replace(/\/$/, '') + '/chat/completions';
  const prompt = `Read the first pages of a scholarly publication and return its metadata as one JSON object with the keys
title, authors (list of {given, family, orcid, affiliation}), doi, year, journal, volume, issue, first_page, last_page,
issn, publisher, abstract, keywords (list), funding (list of {funder, award_ids}), language.
Use null when something is not in the text. Copy text as printed; do not invent identifiers.

TEXT:
${text.slice(0, 12000)}`;
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(llm.apiKey ? { Authorization: 'Bearer ' + llm.apiKey } : {}) },
      body: JSON.stringify({ model: llm.model, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) {
    throw new Error(`The LLM at ${llm.baseUrl} could not be reached from this page. Many providers, the SURF AI Hub among them, do not accept calls from web pages (CORS): use the LLM through bibr instead (see "Set up bibr").`);
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('LLM: ' + (body.error?.message || body.message || r.status + ' ' + r.statusText));
  const content = body.choices?.[0]?.message?.content || '';
  const j = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
  const src = 'LLM (' + llm.model + ')';
  const put = (k, v) => { if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) { rec[k] = v; rec.source[k] = src; } };
  for (const k of ['title', 'journal', 'volume', 'issue', 'first_page', 'last_page', 'issn', 'publisher', 'abstract', 'language']) put(k, j[k]);
  put('doi', normDoi(j.doi));
  put('year', j.year ? String(j.year).slice(0, 4) : null);
  put('keywords', Array.isArray(j.keywords) ? j.keywords : null);
  if (Array.isArray(j.authors) && j.authors.length) {
    put('authors', j.authors.map(a => ({ given: a.given, family: a.family, name: [a.given, a.family].filter(Boolean).join(' '), orcid: a.orcid || null })));
    const affs = [...new Set(j.authors.map(a => a.affiliation).filter(Boolean))];
    if (affs.length) put('affiliations', affs.map(text => ({ text })));
  }
  if (Array.isArray(j.funding) && j.funding.length) put('funding', j.funding.map(f => ({ funder: f.funder, award_ids: f.award_ids || [] })));
  rec.engine += ' + LLM';
  return rec;
}
