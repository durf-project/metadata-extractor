// Exports of all results: JSON (everything), CSV (one row per file), BibTeX and RIS (the metadata).

import { normDoi } from './util.js';

const best = (res, source) => (res.recon?.matches || []).filter(m => m.source === source).sort((a, b) => b.score - a.score)[0];

function authorList(r) {
  return (r.record.authors || []).map(a => a.family ? `${a.family}, ${a.given || ''}`.trim().replace(/,$/, '') : a.name);
}

function doiOf(r) { return normDoi(r.record.doi) || r.recon?.derived?.doi?.value || null; }

export function toJson(results) {
  return JSON.stringify({
    generator: 'DURF metadata extractor (proof of concept)',
    created: new Date().toISOString(),
    results: results.map(r => ({ file: r.file.name, status: r.status, error: r.error || null, metadata: r.record, reconciliation: r.recon })),
  }, null, 2);
}

export function toCsv(results) {
  const cols = ['file', 'status', 'engine', 'title', 'authors', 'year', 'doi', 'doi_source', 'handle', 'journal', 'keywords',
    'cris_record', 'cris_repository', 'cris_basis', 'cris_score', 'cris_has_file', 'openalex_id', 'openalex_score', 'openaire_id', 'openaire_score', 'suggestions'];
  const rows = results.map(r => {
    const c = best(r, 'CRIS'), oa = best(r, 'OpenAlex'), ox = best(r, 'OpenAIRE'), rec = r.record || {};
    return {
      file: r.file.name, status: r.status, engine: rec.engine, title: rec.title, authors: authorList(r).join('; '), year: rec.year,
      doi: doiOf(r), doi_source: rec.doi ? (rec.source?.doi || '') : (r.recon?.derived?.doi?.from || ''), handle: rec.handle,
      journal: rec.journal, keywords: (rec.keywords || []).join('; '),
      cris_record: c?.id, cris_repository: c?.repository, cris_basis: c?.basis, cris_score: c?.score, cris_has_file: c ? (c.files ? 'yes' : 'no') : '',
      openalex_id: oa?.id, openalex_score: oa?.score, openaire_id: ox?.id, openaire_score: ox?.score,
      suggestions: (r.recon?.suggestions || []).map(s => s.items.join(' ')).join(' | '),
    };
  });
  const q = v => { const s = v == null ? '' : String(v); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return '﻿' + [cols.join(','), ...rows.map(r => cols.map(k => q(r[k])).join(','))].join('\r\n') + '\r\n';
}

function key(r, i) {
  const a = (r.record.authors?.[0]?.family || r.record.authors?.[0]?.name || 'anon').split(/\s+/).pop().replace(/[^A-Za-z]/g, '').toLowerCase();
  return `${a || 'anon'}${r.record.year || ''}_${i + 1}`;
}

export function toBibtex(results) {
  const b = v => String(v).replace(/[{}]/g, '');
  return results.filter(r => r.record).map((r, i) => {
    const rec = r.record, f = [];
    if (rec.title) f.push(`  title = {${b(rec.title)}}`);
    const au = authorList(r); if (au.length) f.push(`  author = {${au.map(b).join(' and ')}}`);
    if (rec.year) f.push(`  year = {${rec.year}}`);
    if (rec.journal) f.push(`  journal = {${b(rec.journal)}}`);
    for (const k of ['volume', 'issue', 'issn', 'publisher']) if (rec[k]) f.push(`  ${k === 'issue' ? 'number' : k} = {${b(rec[k])}}`);
    if (rec.first_page) f.push(`  pages = {${rec.first_page}${rec.last_page ? '--' + rec.last_page : ''}}`);
    const doi = doiOf(r); if (doi) f.push(`  doi = {${doi}}`);
    if (rec.abstract) f.push(`  abstract = {${b(rec.abstract)}}`);
    if (rec.keywords?.length) f.push(`  keywords = {${rec.keywords.map(b).join(', ')}}`);
    f.push(`  note = {Extracted from ${b(r.file.name)}}`);
    return `@${rec.journal ? 'article' : 'misc'}{${key(r, i)},\n${f.join(',\n')}\n}`;
  }).join('\n\n') + '\n';
}

export function toRis(results) {
  return results.filter(r => r.record).map(r => {
    const rec = r.record, l = [`TY  - ${rec.journal ? 'JOUR' : 'GEN'}`];
    if (rec.title) l.push(`TI  - ${rec.title}`);
    for (const a of authorList(r)) l.push(`AU  - ${a}`);
    if (rec.year) l.push(`PY  - ${rec.year}`);
    if (rec.journal) l.push(`JO  - ${rec.journal}`);
    if (rec.volume) l.push(`VL  - ${rec.volume}`);
    if (rec.issue) l.push(`IS  - ${rec.issue}`);
    if (rec.first_page) l.push(`SP  - ${rec.first_page}`);
    if (rec.last_page) l.push(`EP  - ${rec.last_page}`);
    if (rec.issn) l.push(`SN  - ${rec.issn}`);
    const doi = doiOf(r); if (doi) l.push(`DO  - ${doi}`);
    if (rec.abstract) l.push(`AB  - ${rec.abstract}`);
    for (const k of rec.keywords || []) l.push(`KW  - ${k}`);
    l.push('ER  - ');
    return l.join('\r\n');
  }).join('\r\n\r\n') + '\r\n';
}
