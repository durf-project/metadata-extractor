// Reconciliation: link an extracted record to existing records and identifiers.
//
// Order, as agreed for DURF:
//  1. DOI or Handle from the PDF  -> CRIS records (ORI DuckLake, cris.publications), exact.
//  2. OpenAlex and OpenAIRE       -> by DOI; without a DOI by title (fuzzy), giving their work IDs
//                                    and often a DOI, which is then looked up in CRIS as well.
//  3. CRIS by title (fuzzy)       -> for records that have no DOI or Handle at all.
//  4. Authors -> ORCID / OpenAlex author IDs, affiliations -> ROR, funders and projects, OpenAPC.
//
// CRIS is queried in this browser with DuckDB-WASM from a compact index built from the ORI DuckLake
// (data/cris, see scripts/build_cris_index.py). OpenAlex and OpenAIRE are queried through their public
// APIs: their work IDs are the same keys as in the DuckLake tables openalex.works and
// openaire.publications, so every match comes with the DuckLake query for the full record.

import * as duckdb from '../lib/duckdb/duckdb-browser.bundle.mjs';
import { normDoi, normHandle, titleKey, titleSimilarity, surname, getJson } from './util.js';

export const LAKE = 'https://objectstore.surf.nl/cea01a7216d64348b7e51e5f3fc1901d:sprouts/catalog.ducklake';
const ACCEPT = 0.85;     // title similarity from which a match counts as the same publication
const SUGGEST = 0.7;     // ... and from which it is shown as a possible match

// ------------------------------------------------------------------ DuckDB-WASM and the CRIS index

let dbPromise = null, crisInfo = null, lakeAttached = null;

export async function db() {
  if (!dbPromise) dbPromise = (async () => {
    const base = new URL('../lib/duckdb/', import.meta.url).href;
    const worker = new Worker(base + 'duckdb-browser-eh.worker.js');
    const d = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING), worker);
    await d.instantiate(base + 'duckdb-eh.wasm');
    const conn = await d.connect();
    await crisIndexInfo();
    const files = crisInfo.parts.map(p => new URL('../data/cris/' + p, import.meta.url).href);
    for (const [i, url] of files.entries()) await d.registerFileURL(`cris-${i}.parquet`, url, duckdb.DuckDBDataProtocol.HTTP, false);
    const list = files.map((_, i) => `'cris-${i}.parquet'`).join(',');
    await conn.query(`CREATE VIEW cris AS SELECT * FROM read_parquet([${list}])`);
    const repos = crisInfo.repositories;
    await conn.query(`CREATE TABLE repos AS SELECT * FROM (VALUES ${repos.map(r => `(${[r.repository, r.institution, r.ror, r.oai_prefix, r.url_prefix].map(sqlStr).join(',')})`).join(',')}) t(repository, institution, ror, oai_prefix, url_prefix)`);
    return { d, conn };
  })();
  return dbPromise;
}

export function sqlStr(v) { return v == null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'"; }

export async function crisIndexInfo() {
  return crisInfo || (crisInfo = await getJson(new URL('../data/cris/index.json', import.meta.url).href));
}

async function crisQuery(where, params) {
  const { conn } = await db();
  const stmt = await conn.prepare(`
    SELECT c.*, r.institution, r.ror,
      coalesce(c.oai_id, r.oai_prefix || c.rid) AS oai, coalesce(c.url, CASE WHEN r.url_prefix <> '' THEN r.url_prefix || c.rid END) AS link
    FROM cris c JOIN repos r USING (repository) WHERE ${where} LIMIT 200`);
  const res = await stmt.query(...params);
  await stmt.close();
  return res.toArray().map(r => {
    const o = r.toJSON();
    for (const k in o) if (typeof o[k] === 'bigint') o[k] = Number(o[k]);
    return o;
  });
}

function crisMatch(row, basis, score) {
  return {
    source: 'CRIS', id: row.oai, url: row.link, title: row.title, year: row.year, doi: row.doi, handle: row.handle,
    repository: row.repository, institution: row.institution, ror: row.ror, files: row.files, access: row.access,
    authors: row.first_authors, author_count: row.authors, type: row.type, basis, score,
    lake_sql: `SELECT * FROM lake.cris.publications WHERE header.identifier = ${sqlStr(row.oai)};`,
  };
}

async function crisByIds(doi, handle) {
  const out = [];
  if (doi) for (const r of await crisQuery('c.doi = ?', [doi])) out.push(crisMatch(r, 'DOI', 1));
  if (handle) for (const r of await crisQuery('c.handle = ?', [handle])) if (!out.some(m => m.id === r.oai)) out.push(crisMatch(r, 'Handle', 1));
  return out;
}

async function crisByTitle(rec) {
  const key = titleKey(rec.title);
  if (key.length < 12) return [];
  // the index is sorted on the key, so a prefix range reads only a few row groups; try the title
  // with and without a leading article, so "The compound…" still finds "A compound…"
  const bare = titleKey(rec.title.replace(/^\s*(the|an?|de|het|een|der|die|das|le|la|les)\s+/i, ''));
  const prefixes = [...new Set([key, bare, ...['a', 'an', 'the', 'de', 'het', 'een'].map(a => a + bare)].map(k => k.slice(0, 16)))];
  const seen = new Set(), rows = [];
  for (const pre of prefixes) {
    for (const r of await crisQuery('c.tkey >= ? AND c.tkey < ?', [pre, pre + '~'])) if (!seen.has(r.oai)) { seen.add(r.oai); rows.push(r); }
  }
  return rows.map(r => {
    let s = titleSimilarity(rec.title, r.title);
    if (rec.year && r.year && Math.abs(rec.year - r.year) > 1) s -= 0.1;
    const fa = rec.authors[0] ? surname(rec.authors[0].family || rec.authors[0].name).toLowerCase() : '';
    if (fa && r.first_authors && r.first_authors.toLowerCase().includes(fa)) s += 0.05;
    return crisMatch(r, 'title' + (fa && r.first_authors?.toLowerCase().includes(fa) ? ' + first author' : ''), capScore(s, rec.title, r.title));
  }).filter(m => m.score >= SUGGEST).sort((a, b) => b.score - a.score).slice(0, 5);
}

// ------------------------------------------------------------------ OpenAlex and OpenAIRE (public APIs)

function scoreCandidate(rec, title, year, authorNames) {
  let s = titleSimilarity(rec.title, title);
  if (rec.year && year && Math.abs(rec.year - year) > 1) s -= 0.1;
  const fa = rec.authors[0] ? surname(rec.authors[0].family || rec.authors[0].name).toLowerCase() : '';
  if (fa && authorNames.some(n => surname(n).toLowerCase() === fa)) s += 0.05;
  return capScore(s, rec.title, title);
}

/** 100% only for an identical title; the first-author bonus ranks, it does not make a title identical. */
function capScore(s, a, b) {
  return titleKey(a) === titleKey(b) ? 1 : Math.min(0.99, Math.round(s * 1000) / 1000);
}

function fromOpenAlex(w, basis, score) {
  return {
    source: 'OpenAlex', id: w.id, url: w.id, title: w.title || w.display_name, year: w.publication_year, doi: normDoi(w.doi),
    type: w.type, basis, score,
    authors: (w.authorships || []).map(a => a.author?.display_name).filter(Boolean).slice(0, 3).join('; '),
    authorships: (w.authorships || []).map(a => ({
      name: a.author?.display_name, openalex: a.author?.id, orcid: a.author?.orcid?.replace('https://orcid.org/', '') || null,
      institutions: (a.institutions || []).map(i => ({ name: i.display_name, ror: i.ror })),
    })),
    funders: [...(w.funders || []).map(f => ({ funder: f.display_name, ror: f.ror || null, award_ids: [] })),
      ...(w.grants || []).map(g => ({ funder: g.funder_display_name, award_ids: g.award_id ? [g.award_id] : [] })),
      ...(w.awards || []).map(g => ({ funder: g.funder_display_name, award_ids: g.funder_award_id ? [g.funder_award_id] : [] }))],
    oa: w.open_access?.oa_status, venue: w.primary_location?.source?.display_name,
    lake_sql: `SELECT * FROM lake.openalex.works WHERE id = ${sqlStr(w.id)};`,
  };
}

async function openAlex(rec, doi) {
  const base = 'https://api.openalex.org/works';
  if (doi) {
    try { return [fromOpenAlex(await getJson(`${base}/doi:${encodeURIComponent(doi)}`), 'DOI', 1)]; } catch { /* not in OpenAlex */ }
  }
  if (!rec.title) return [];
  const q = rec.title.replace(/[^\p{L}\p{N} ]+/gu, ' ').trim().slice(0, 250);
  const res = await getJson(`${base}?search=${encodeURIComponent(q)}&per_page=5`);
  return (res.results || [])
    .map(w => fromOpenAlex(w, 'title (search)', scoreCandidate(rec, w.title || w.display_name, w.publication_year, (w.authorships || []).map(a => a.author?.display_name || ''))))
    .filter(m => m.score >= SUGGEST).sort((a, b) => b.score - a.score).slice(0, 3);
}

function fromOpenAire(p, basis, score) {
  const pids = p.pids || [];
  const doi = normDoi(pids.find(x => x.scheme === 'doi')?.value);
  return {
    source: 'OpenAIRE', id: p.id, url: 'https://explore.openaire.eu/search/result?id=' + encodeURIComponent(p.id),
    title: p.mainTitle, year: p.publicationDate ? Number(p.publicationDate.slice(0, 4)) : null, doi, type: p.type, basis, score,
    authors: (p.authors || []).map(a => a.fullName).slice(0, 3).join('; '),
    original_ids: (p.originalIds || []).slice(0, 12),
    projects: (p.projects || []).map(pr => ({ funder: pr.fundings?.[0]?.shortName || pr.fundings?.[0]?.name || null, code: pr.code, acronym: pr.acronym, title: pr.title })),
    organizations: (p.organizations || []).map(o => ({ name: o.legalName, ror: (o.pids || []).find(x => x.scheme === 'ROR')?.value || null })),
    access: p.bestAccessRight?.label,
    lake_sql: `SELECT * FROM lake.openaire.publications WHERE id = ${sqlStr(p.id)};`,
  };
}

async function openAire(rec, doi) {
  const base = 'https://api.openaire.eu/graph/v2/researchProducts';
  if (doi) {
    const res = await getJson(`${base}?pid=${encodeURIComponent(doi)}&pageSize=3`).catch(() => null);
    if (res?.results?.length) return res.results.slice(0, 1).map(p => fromOpenAire(p, 'DOI', 1));
  }
  if (!rec.title) return [];
  const res = await getJson(`${base}?mainTitle=${encodeURIComponent(rec.title.slice(0, 250))}&pageSize=5`).catch(() => null);
  return (res?.results || [])
    .map(p => fromOpenAire(p, 'title (search)', scoreCandidate(rec, p.mainTitle, p.publicationDate ? Number(p.publicationDate.slice(0, 4)) : null, (p.authors || []).map(a => a.fullName || ''))))
    .filter(m => m.score >= SUGGEST).sort((a, b) => b.score - a.score).slice(0, 3);
}

// ------------------------------------------------------------------ ROR and OpenAPC

async function rorFor(text) {
  const res = await getJson(`https://api.ror.org/v2/organizations?affiliation=${encodeURIComponent(text.slice(0, 300))}`);
  const hit = (res.items || []).find(i => i.chosen) || null;
  if (!hit) return null;
  const name = (hit.organization.names || []).find(n => n.types?.includes('ror_display'))?.value;
  return { ror: hit.organization.id, ror_name: name, ror_score: hit.score, ror_source: 'ROR API' };
}

async function openApc(doi) {
  const { d, conn } = await db();
  if (!lakeAttached) lakeAttached = conn.query(`INSTALL ducklake; LOAD ducklake; ATTACH 'ducklake:${LAKE}' AS lake (READ_ONLY)`).catch(e => { lakeAttached = null; throw e; });
  await lakeAttached;
  const stmt = await conn.prepare(`SELECT institution, period, euro, publisher, journal_full_title, is_hybrid FROM lake.openapc.apc WHERE lower(doi) = ? LIMIT 10`);
  const rows = (await stmt.query(doi)).toArray().map(r => r.toJSON());
  await stmt.close();
  return rows.map(r => ({ ...r, euro: r.euro == null ? null : Number(r.euro), period: r.period == null ? null : Number(r.period) }));
}

// ------------------------------------------------------------------ the whole step

/**
 * known: the CRIS record a PDF came from, when it was picked in "From your repository"
 * ({repository, rid, title, doi, year}). It is always kept as a match, so the suggestions are about
 * that record, and it shows whether the other matches agree with it.
 */
export async function reconcile(rec, opts, log = () => {}, known = null) {
  const out = { matches: [], derived: {}, notes: [], apc: [] };
  const add = ms => { for (const m of ms) if (!out.matches.some(x => x.source === m.source && x.id === m.id)) out.matches.push(m); };
  const safely = async (label, fn) => { try { return await fn(); } catch (e) { out.notes.push(`${label}: ${e.message}`); return []; } };
  let doi = normDoi(rec.doi), handle = normHandle(rec.handle);

  if (opts.crisIds && (doi || handle)) { log('CRIS: DOI / Handle'); add(await safely('CRIS', () => crisByIds(doi, handle))); }
  if (opts.openalex) { log('OpenAlex'); add(await safely('OpenAlex', () => openAlex(rec, doi))); }
  if (opts.openaire) { log('OpenAIRE'); add(await safely('OpenAIRE', () => openAire(rec, doi))); }

  // a DOI found by a confident title match in OpenAlex or OpenAIRE is looked up in CRIS too
  if (!doi) {
    const best = out.matches.filter(m => m.source !== 'CRIS' && m.doi && m.score >= ACCEPT).sort((a, b) => b.score - a.score)[0];
    if (best) {
      out.derived.doi = { value: best.doi, from: `${best.source} (title match ${Math.round(best.score * 100)}%)` };
      if (opts.crisIds) { log('CRIS: DOI from ' + best.source); add((await safely('CRIS', () => crisByIds(best.doi, null))).map(m => ({ ...m, basis: 'DOI via ' + best.source }))); }
    }
  }
  if (opts.crisTitle && !out.matches.some(m => m.source === 'CRIS' && m.score === 1)) { log('CRIS: title'); add(await safely('CRIS title', () => crisByTitle(rec))); }

  // authors -> ORCID and OpenAlex author IDs, from a confident OpenAlex match
  const oa = out.matches.find(m => m.source === 'OpenAlex' && m.score >= ACCEPT);
  if (opts.authors && oa) {
    out.derived.authors = rec.authors.map(a => {
      const s = surname(a.family || a.name).toLowerCase();
      const hit = oa.authorships.find(x => surname(x.name).toLowerCase() === s);
      return hit ? { name: a.name, orcid: a.orcid || hit.orcid, openalex: hit.openalex, institutions: hit.institutions } : { name: a.name, orcid: a.orcid || null };
    });
  }
  // affiliations -> ROR, for those bibr did not match already
  if (opts.ror && rec.affiliations.length) {
    log('ROR');
    out.derived.affiliations = [];
    for (const a of rec.affiliations.slice(0, 8)) {
      const r = a.ror ? a : { ...a, ...(await safely('ROR', () => rorFor(a.text)) || {}) };
      out.derived.affiliations.push(r);
    }
  }
  // funders and projects, from OpenAlex and OpenAIRE
  if (opts.funders) {
    const ox = out.matches.find(m => m.source === 'OpenAIRE' && m.score >= ACCEPT);
    out.derived.funding = [...(oa?.funders || []), ...(ox?.projects || []).map(p => ({ funder: p.funder, award_ids: p.code ? [p.code] : [], project: p.acronym || p.title }))];
  }
  const anyDoi = doi || out.derived.doi?.value;
  if (opts.openapc && anyDoi) { log('OpenAPC (DuckLake)'); out.apc = await safely('OpenAPC', () => openApc(anyDoi)); }

  if (known) {
    const info = await crisIndexInfo();
    const r = info.repositories.find(x => x.repository === known.repository) || {};
    const oai = (r.oai_prefix || '') + known.rid;
    const knownLabel = known.files === 0 ? 'the record this PDF is meant for' : 'the record this PDF came from';
    const hit = out.matches.find(m => m.source === 'CRIS' && m.id === oai);
    if (hit && known.files != null) hit.files = known.files;
    if (hit) { hit.basis = knownLabel + ' (also found by ' + hit.basis + ')'; hit.score = 1; hit.known = true; }
    else out.matches.push({
      source: 'CRIS', id: oai, url: r.url_prefix ? r.url_prefix + known.rid : null, title: known.title, year: known.year, doi: known.doi,
      repository: known.repository, institution: r.institution, ror: r.ror, files: known.files ?? 1, basis: knownLabel, score: 1, known: true,
      lake_sql: `SELECT * FROM lake.cris.publications WHERE header.identifier = ${sqlStr(oai)};`,
    });
  }
  out.matches.sort((a, b) => b.score - a.score || (b.known ? 1 : 0) - (a.known ? 1 : 0) || (a.source === 'CRIS' ? -1 : 1));
  out.suggestions = suggestions(rec, out);
  return out;
}

/** What the PDF (and the matches) could add to each CRIS record that was found. */
function suggestions(rec, out) {
  const doi = normDoi(rec.doi) || out.derived.doi?.value;
  const orcids = (out.derived.authors || rec.authors).filter(a => a.orcid).length;
  const funding = (out.derived.funding?.length ? out.derived.funding : rec.funding).length;
  const ids = out.matches.filter(m => m.source !== 'CRIS' && m.score >= ACCEPT).map(m => `${m.source} ${m.id}`);
  return out.matches.filter(m => m.source === 'CRIS' && m.score >= ACCEPT).map(m => {
    const s = [];
    if (m.known && rec.title && m.title && titleSimilarity(rec.title, m.title) < 0.7) {
      s.push(`Probably not this publication: the PDF is \u201c${rec.title}\u201d, the record \u201c${m.title}\u201d. Do not deposit it before checking.`);
      return { record: m.id, url: m.url, repository: m.repository, institution: m.institution, items: s, mismatch: true };
    }
    if (rec.title && m.title && titleKey(rec.title) !== titleKey(m.title)) s.push(`The title in the PDF differs from the record: “${rec.title}”. Check which one is right.`);
    if (!m.files) s.push('Add this PDF as full text: the record has no file (DURF theme 3).');
    if (!m.doi && normDoi(rec.doi)) s.push(`Add the DOI ${normDoi(rec.doi)}.`);
    else if (!m.doi && doi) s.push(`Possible DOI ${doi}, found by title in ${out.derived.doi.from.split(' ')[0]}: check that it is the same version (not a preprint) before adding it.`);
    if (!m.year && rec.year) s.push(`Add the publication year ${rec.year}.`);
    if (m.author_count != null && rec.authors.length > m.author_count) s.push(`The PDF lists ${rec.authors.length} authors, the record ${m.author_count || 0}.`);
    if (orcids) s.push(`Add ORCID iDs for ${orcids} author${orcids > 1 ? 's' : ''}.`);
    if (funding) s.push(`Add funding information (${funding} funder${funding > 1 ? 's' : ''} or projects).`);
    if (rec.abstract) s.push('Check the abstract and keywords against the record.');
    if (ids.length) s.push('Store the identifiers ' + ids.join(', ') + ' with the record.');
    return { record: m.id, url: m.url, repository: m.repository, institution: m.institution, items: s };
  });
}
