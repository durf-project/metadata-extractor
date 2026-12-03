// "From your repository": the institutional PDFs of one repository (data/files, built by
// scripts/build_files_index.py from the ORI DuckLake), with facets to make a selection and a
// random test selection. Queried with DuckDB-WASM, like the CRIS index.

import * as duckdb from '../lib/duckdb/duckdb-browser.bundle.mjs';
import { db, sqlStr } from './reconcile.js';
import { getJson } from './util.js';

export const FACETS = [
  { key: 'year', label: 'Publication year', expr: "coalesce(CAST(year AS VARCHAR), 'No year')", order: "value = 'No year', value DESC" },
  { key: 'type', label: 'Publication type', expr: 'type', order: 'n DESC' },
  { key: 'publisher', label: 'Publisher', expr: 'publisher', order: 'n DESC' },
  { key: 'access', label: 'Access (record)', expr: 'access', order: 'n DESC' },
  { key: 'file_access', label: 'Access (file)', expr: 'file_access', order: 'n DESC' },
];

let filesInfo = null, ready = null;

export async function filesIndexInfo() {
  return filesInfo || (filesInfo = await getJson(new URL('../data/files/index.json', import.meta.url).href));
}

async function conn() {
  if (!ready) ready = (async () => {
    const { d, conn } = await db();
    const info = await filesIndexInfo();
    const urls = info.parts.map(p => new URL('../data/files/' + p, import.meta.url).href);
    for (const [i, u] of urls.entries()) await d.registerFileURL(`files-${i}.parquet`, u, duckdb.DuckDBDataProtocol.HTTP, false);
    await conn.query(`CREATE VIEW files AS SELECT * FROM read_parquet([${urls.map((_, i) => `'files-${i}.parquet'`).join(',')}])`);
    return conn;
  })();
  return ready;
}

const plain = rows => rows.toArray().map(r => { const o = r.toJSON(); for (const k in o) if (typeof o[k] === 'bigint') o[k] = Number(o[k]); return o; });

/** WHERE clause for a repository and the chosen facet values, optionally leaving one facet out. */
function where(repository, chosen, except = null) {
  const parts = [`repository = ${sqlStr(repository)}`];
  for (const f of FACETS) {
    if (f.key === except || !chosen[f.key]?.size) continue;
    parts.push(`${f.expr} IN (${[...chosen[f.key]].map(sqlStr).join(',')})`);
  }
  return parts.join(' AND ');
}

/** Counts per facet value (each facet counted with the other facets applied), and the totals. */
export async function facets(repository, chosen) {
  const c = await conn();
  const out = {};
  for (const f of FACETS) {
    const res = await c.query(`SELECT ${f.expr} AS value, count(*) AS n FROM files WHERE ${where(repository, chosen, f.key)} GROUP BY 1 ORDER BY ${f.order} LIMIT 400`);
    out[f.key] = plain(res);
  }
  const tot = plain(await c.query(`SELECT count(*) AS pdfs, count(DISTINCT rid) AS records FROM files WHERE ${where(repository, chosen)}`))[0];
  return { facets: out, total: tot };
}

/** The selected files: all of them, or a random test selection of `sample` (stable per seed). */
export async function selection(repository, chosen, { sample = 0, seed = 1, limit = 5000 } = {}) {
  const c = await conn();
  const order = sample ? `hash(rid || url || '${Number(seed)}')` : 'year DESC NULLS LAST, rid';
  const res = await c.query(`SELECT repository, rid, title, doi, year, type, publisher, access, file_access, url, size
    FROM files WHERE ${where(repository, chosen)} ORDER BY ${order} LIMIT ${sample || limit}`);
  const rows = plain(res);
  const seen = {};
  for (const r of rows) {      // file name: repository__record__n.pdf, so a downloaded PDF finds its record again
    seen[r.rid] = (seen[r.rid] || 0) + 1;
    r.file_name = `${r.repository}__${r.rid}__${seen[r.rid]}.pdf`;
  }
  return rows;
}

let fillReady = null;
async function fillView() {
  if (!fillReady) fillReady = (async () => {
    const { d, conn } = await db();
    const info = await getJson(new URL('../data/fill/index.json', import.meta.url).href);
    const urls = info.parts.map(p => new URL('../data/fill/' + p, import.meta.url).href);
    for (const [i, u] of urls.entries()) await d.registerFileURL(`fillx-${i}.parquet`, u, duckdb.DuckDBDataProtocol.HTTP, false);
    await conn.query(`CREATE OR REPLACE VIEW fill AS SELECT * FROM read_parquet([${urls.map((_, i) => `'fillx-${i}.parquet'`).join(',')}])`);
  })();
  return fillReady;
}

/** The record behind a file name made by selection() (also bibr batch output: <stem>.json). */
export async function recordForFileName(name) {
  const m = name.match(/^(.+?)__(.+?)__\d+(?:\.core)?\.(pdf|json)$/i);
  if (!m) return null;
  const c = await conn();
  const q = `repository = ${sqlStr(m[1])} AND rid = ${sqlStr(m[2])}`;
  let rows = plain(await c.query(`SELECT repository, rid, title, doi, year, 1 AS files FROM files WHERE ${q} LIMIT 1`));
  if (!rows.length) {   // a record without a PDF yet, from the full text capture tool
    await fillView();
    rows = plain(await c.query(`SELECT repository, rid, title, doi, year, 0 AS files FROM fill WHERE ${q} LIMIT 1`));
  }
  return rows[0] || null;
}

// ------------------------------------------------------------------ downloads for a selection

export function csvList(rows) {
  const cols = ['file_name', 'repository', 'rid', 'title', 'doi', 'year', 'type', 'publisher', 'access', 'file_access', 'url'];
  const q = v => { const s = v == null ? '' : String(v); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return '﻿' + [cols.join(','), ...rows.map(r => cols.map(k => q(r[k])).join(','))].join('\r\n') + '\r\n';
}

export function bashScript(rows, label) {
  const sh = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
  return `#!/usr/bin/env bash
# DURF metadata extractor: ${label}
# Downloads ${rows.length} PDFs into ./durf-pdfs, named repository__record__n.pdf so the page
# recognises their records. Run it on a network that can reach the repository.
set -u
mkdir -p durf-pdfs && cd durf-pdfs
dl() { [ -s "$1" ] || curl -fsSL --retry 2 -A "DURF-metadata-extractor" -o "$1" "$2" || echo "failed: $2" >&2; }
${rows.map(r => `dl ${sh(r.file_name)} ${sh(r.url)}`).join('\n')}
echo "Done. Drop the PDFs on the page, or run: bibr batch durf-pdfs --out durf-bibr  (and drop the .json files)"
`;
}

export function powershellScript(rows, label) {
  const ps = s => "'" + String(s).replace(/'/g, "''") + "'";
  return `# DURF metadata extractor: ${label}
# Downloads ${rows.length} PDFs into .\\durf-pdfs, named repository__record__n.pdf so the page
# recognises their records. Run it on a network that can reach the repository.
New-Item -ItemType Directory -Force durf-pdfs | Out-Null
Set-Location durf-pdfs
function dl($name, $url) { if (-not (Test-Path $name)) { try { Invoke-WebRequest -Uri $url -OutFile $name -UserAgent 'DURF-metadata-extractor' } catch { Write-Warning "failed: $url" } } }
${rows.map(r => `dl ${ps(r.file_name)} ${ps(r.url)}`).join('\n')}
Write-Host "Done. Drop the PDFs on the page, or run: bibr batch durf-pdfs --out durf-bibr  (and drop the .json files)"
`;
}

/** Try to fetch a repository PDF from this page. Most repositories do not allow it (CORS). */
export async function fetchPdf(row) {
  const r = await fetch(row.url, { mode: 'cors', signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  const blob = await r.blob();
  return new File([blob], row.file_name, { type: 'application/pdf' });
}
