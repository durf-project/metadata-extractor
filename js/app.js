// The page: settings and profiles, the file queue, running extraction and reconciliation, results.

import { extractInBrowser, extractWithBibr, bibrHealth } from './extract.js';
import { reconcile, crisIndexInfo } from './reconcile.js';
import { toJson, toCsv, toBibtex, toRis } from './export.js';
import { esc, download, normDoi } from './util.js';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

// ------------------------------------------------------------------ profiles and options

const PROFILES = {
  fast: {
    hint: 'Fast: the browser reads the PDF, and only exact matches are made (DOI or Handle in CRIS, DOI in OpenAlex). Seconds per file.',
    engine: 'browser', bibrMode: 'fast', references: false, crossref: false, maxPages: 2,
    crisIds: true, openalex: true, openaire: false, crisTitle: false, authors: false, ror: false, funders: false, openapc: false,
  },
  balanced: {
    hint: 'Balanced: bibr with local models when it is running (otherwise the browser), and matching by DOI and by title in CRIS, OpenAlex and OpenAIRE, with ORCID, ROR and funders.',
    engine: 'auto', bibrMode: 'fast', references: true, crossref: false, maxPages: 3,
    crisIds: true, openalex: true, openaire: true, crisTitle: true, authors: true, ror: true, funders: true, openapc: false,
  },
  accurate: {
    hint: 'Accurate: bibr in full mode (an LLM such as the SURF AI Hub reads what the local models are unsure of), references checked in Crossref, and every reconciliation step including OpenAPC. Slowest.',
    engine: 'bibr', bibrMode: 'full', references: true, crossref: true, maxPages: 5,
    crisIds: true, openalex: true, openaire: true, crisTitle: true, authors: true, ror: true, funders: true, openapc: true,
  },
};
const OPTION_KEYS = Object.keys(PROFILES.fast).filter(k => k !== 'hint');
const STORE = 'durf-metadata-extractor';

function load() {
  try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
}
function save(state) {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* private mode */ }
}

const saved = load();
let opts = { ...PROFILES.balanced, bibrUrl: 'http://127.0.0.1:8000', bibrKey: '', ...saved.opts };
let profile = saved.profile || 'balanced';

function readForm() {
  const o = { ...opts };
  o.engine = $('input[name="engine"]:checked')?.value || 'auto';
  o.bibrMode = $('input[name="bibrMode"]:checked')?.value || 'fast';
  for (const k of ['references', 'crossref', 'crisIds', 'openalex', 'openaire', 'crisTitle', 'authors', 'ror', 'funders', 'openapc']) o[k] = $('#' + k).checked;
  o.maxPages = Math.max(1, Math.min(50, Number($('#maxPages').value) || 2));
  o.bibrUrl = $('#bibrUrl').value.trim() || 'http://127.0.0.1:8000';
  o.bibrKey = $('#bibrKey').value;
  return o;
}

function writeForm() {
  $$('input[name="engine"]').forEach(i => { i.checked = i.value === opts.engine; });
  $$('input[name="bibrMode"]').forEach(i => { i.checked = i.value === opts.bibrMode; });
  for (const k of ['references', 'crossref', 'crisIds', 'openalex', 'openaire', 'crisTitle', 'authors', 'ror', 'funders', 'openapc']) $('#' + k).checked = !!opts[k];
  $('#maxPages').value = opts.maxPages;
  $('#bibrUrl').value = opts.bibrUrl;
  $('#bibrKey').value = opts.bibrKey || '';
  $$('[data-profile]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.profile === profile)));
  $('#profile-hint').textContent = profile === 'custom' ? 'Custom: your own combination of options.' : PROFILES[profile].hint;
}

function matchingProfile(o) {
  return Object.keys(PROFILES).find(p => OPTION_KEYS.every(k => PROFILES[p][k] === o[k])) || 'custom';
}

function onOptionsChanged() {
  opts = readForm();
  profile = matchingProfile(opts);
  writeForm();
  save({ opts: { ...opts, bibrKey: undefined }, profile });   // never store the key
}

$$('[data-profile]').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.profile === 'custom') return;
  profile = b.dataset.profile;
  const { hint, ...p } = PROFILES[profile];
  opts = { ...opts, ...p };
  writeForm();
  save({ opts: { ...opts, bibrKey: undefined }, profile });
}));
$$('.options input').forEach(i => i.addEventListener('change', onOptionsChanged));

// ------------------------------------------------------------------ bibr status

let bibrUp = null;
async function checkBibr() {
  const dot = $('#bibr-dot');
  dot.className = 'status-dot';
  dot.title = 'checking…';
  bibrUp = await bibrHealth(opts.bibrUrl);
  dot.className = 'status-dot ' + (bibrUp ? 'ok' : 'no');
  dot.title = bibrUp ? 'bibr is running' : 'no bibr server at this address (see How it works)';
  return bibrUp;
}
$('#bibr-check').addEventListener('click', () => { onOptionsChanged(); checkBibr(); });

// ------------------------------------------------------------------ files

let items = [];   // { id, file, status, record, recon, error }

function addFiles(list) {
  for (const f of list) {
    if (items.some(i => i.file.name === f.name && i.file.size === f.size)) continue;
    items.push({ id: crypto.randomUUID(), file: f, status: 'waiting' });
  }
  renderQueue();
}

const drop = $('#drop');
drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });
$('#file').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
$('#clear').addEventListener('click', () => { items = []; renderQueue(); renderResults(); });

function bestMatch(it) {
  const m = (it.recon?.matches || [])[0];
  if (!m) return it.recon ? '<span class="muted">no match</span>' : '';
  return `${esc(m.source)} <span class="score">${Math.round(m.score * 100)}%</span> <span class="muted">${esc(m.basis)}</span>`;
}

function renderQueue() {
  const tb = $('#queue tbody');
  $('#queue').hidden = !items.length;
  tb.innerHTML = items.map(it => `<tr>
    <td>${esc(it.file.name)}</td>
    <td>${it.status === 'done' ? '<span class="durf-tag" data-tone="good">done</span>' : it.status === 'error' ? `<span class="durf-tag" data-tone="bad" title="${esc(it.error)}">error</span>` : esc(it.status)}</td>
    <td>${esc(it.record?.title || '')}</td>
    <td>${bestMatch(it)}</td></tr>`).join('');
  const done = items.filter(i => i.record).length;
  $('#summary').textContent = items.length ? `${items.length} file${items.length > 1 ? 's' : ''}, ${done} processed` : '';
  $('#run').disabled = !items.length || running;
  $('#clear').disabled = !items.length || running;
  $$('[data-export]').forEach(b => { b.disabled = !done; });
}

// ------------------------------------------------------------------ running

let running = false;

async function processItem(it) {
  const setStatus = s => { it.status = s; renderQueue(); };
  try {
    let engine = opts.engine;
    if (engine === 'auto') engine = (bibrUp ?? await checkBibr()) ? 'bibr' : 'browser';
    if (engine === 'browser' && !/\.pdf$/i.test(it.file.name) && it.file.type !== 'application/pdf') throw new Error('The browser engine reads PDF only; use bibr for other formats.');
    setStatus(engine === 'bibr' ? 'extracting (bibr)…' : 'extracting…');
    it.record = engine === 'bibr' ? await extractWithBibr(it.file, opts) : await extractInBrowser(it.file, opts);
    setStatus('linking…');
    it.recon = await reconcile(it.record, opts, step => setStatus('linking: ' + step));
    setStatus('done');
  } catch (e) {
    it.error = e.message || String(e);
    setStatus('error');
  }
  renderResult(it);
}

$('#run').addEventListener('click', async () => {
  onOptionsChanged();
  running = true;
  renderQueue();
  if (opts.engine !== 'browser') await checkBibr();
  if (opts.engine === 'bibr' && !bibrUp) {
    for (const it of items.filter(i => i.status !== 'done')) { it.status = 'error'; it.error = `No bibr server at ${opts.bibrUrl}. Start it (see How it works) or choose Browser or Automatic.`; renderResult(it); }
    running = false; renderQueue(); return;
  }
  const todo = items.filter(i => i.status !== 'done');
  const workers = Array.from({ length: Math.min(opts.engine === 'browser' ? 3 : 2, todo.length) }, async () => {
    while (todo.length) await processItem(todo.shift());
  });
  await Promise.all(workers);
  running = false;
  renderQueue();
});

// ------------------------------------------------------------------ results

function field(label, value, src) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '';
  return `<dt>${esc(label)}</dt><dd>${value}${src ? `<span class="src">${esc(src)}</span>` : ''}</dd>`;
}
const link = (url, text) => url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text || url)}</a>` : esc(text || '');

function renderResult(it) {
  $('#results-empty').hidden = true;
  let el = document.getElementById('r-' + it.id);
  if (!el) { el = document.createElement('details'); el.className = 'result durf-card'; el.id = 'r-' + it.id; $('#result-list').appendChild(el); if (!$('#result-list').querySelector('details[open]')) el.open = true; }
  const r = it.record, rc = it.recon;
  if (it.status === 'error') {
    el.innerHTML = `<summary>${esc(it.file.name)} <span class="durf-tag" data-tone="bad">error</span></summary><p>${esc(it.error)}</p>`;
    return;
  }
  const doi = normDoi(r.doi);
  const derived = rc?.derived || {};
  const authors = (derived.authors || r.authors).map(a => esc(a.name || [a.given, a.family].filter(Boolean).join(' ')) +
    (a.orcid ? ` <a href="https://orcid.org/${esc(a.orcid)}" target="_blank" rel="noopener" class="muted">ORCID</a>` : '') +
    (a.openalex ? ` <a href="${esc(a.openalex)}" target="_blank" rel="noopener" class="muted">OpenAlex</a>` : '')).join('; ');
  const affs = (derived.affiliations || r.affiliations).map(a => esc(a.text) + (a.ror ? ` → ${link(a.ror, a.ror_name || a.ror)} <span class="muted">(${esc(a.ror_source || '')})</span>` : '')).join('<br>');
  const funding = (derived.funding?.length ? derived.funding : r.funding).map(f => esc([f.funder, f.project, (f.award_ids || []).join(', ')].filter(Boolean).join(' · ') || f.statement || '')).join('<br>');
  const cris = (rc?.matches || []).filter(m => m.source === 'CRIS');

  el.innerHTML = `
    <summary>${esc(r.title || it.file.name)} <span class="meta">· ${esc(it.file.name)} · ${esc(r.engine)}${cris.some(m => m.score >= 0.85) ? ' · in CRIS' : ''}</span></summary>
    <div class="grid2">
      <div>
        <h3>Extracted metadata</h3>
        <dl class="fields">
          ${field('Title', esc(r.title), r.source.title)}
          ${field('Authors', authors, derived.authors ? (r.source.authors || '') + ' + OpenAlex' : r.source.authors)}
          ${field('DOI', doi ? link('https://doi.org/' + doi, doi) : derived.doi ? link('https://doi.org/' + derived.doi.value, derived.doi.value) : '', doi ? r.source.doi : derived.doi ? 'not in the PDF; from ' + derived.doi.from : '')}
          ${field('Handle', r.handle ? link('https://hdl.handle.net/' + r.handle, r.handle) : '', r.source.handle)}
          ${field('Year', esc(r.year), r.source.year)}
          ${field('Journal', esc([r.journal, r.volume && 'vol. ' + r.volume, r.issue && 'no. ' + r.issue, r.first_page && 'pp. ' + r.first_page + (r.last_page ? '–' + r.last_page : '')].filter(Boolean).join(', ')), r.source.journal)}
          ${field('ISSN', esc(r.issn), r.source.issn)}
          ${field('Publisher', esc(r.publisher), r.source.publisher)}
          ${field('Keywords', esc((r.keywords || []).join('; ')), r.source.keywords)}
          ${field('Affiliations', affs, r.source.affiliations)}
          ${field('Funding', funding, derived.funding?.length ? 'OpenAlex / OpenAIRE' : r.source.funding)}
          ${field('References', r.references.length ? `${r.references.length} references` : '', r.source.references)}
          ${field('Pages', esc(r.pages), '')}
        </dl>
        ${r.abstract ? `<h3 style="margin-top:1rem">Abstract <span class="muted" style="font-weight:400;font-size:.8125rem">${esc(r.source.abstract || '')}</span></h3><p class="abstract">${esc(r.abstract)}</p>` : ''}
        ${r.warnings.length ? `<div class="durf-callout" data-tone="warn"><p>${r.warnings.map(esc).join('<br>')}</p></div>` : ''}
      </div>
      <div>
        <h3>Linked records and identifiers</h3>
        ${rc?.matches?.length ? `<table class="matches"><thead><tr><th>Source</th><th>Record</th><th>Match</th></tr></thead><tbody>
          ${rc.matches.map(m => `<tr>
            <td><strong>${esc(m.source)}</strong>${m.repository ? `<br><span class="muted">${esc(m.institution || m.repository)}</span>` : ''}</td>
            <td>${link(m.url, m.title || m.id)}<br><span class="muted">${esc([m.year, m.authors, m.doi && 'doi ' + m.doi].filter(Boolean).join(' · '))}</span>
              ${m.source === 'CRIS' ? `<br><span class="durf-tag" data-tone="${m.files ? 'good' : 'bad'}">${m.files ? 'has a file' : 'no file'}</span>` : ''}
              <div class="sql" title="Query for the full record in the ORI DuckLake">${esc(m.lake_sql)}</div></td>
            <td><span class="score">${Math.round(m.score * 100)}%</span><br><span class="muted">${esc(m.basis)}</span></td></tr>`).join('')}
        </tbody></table>` : `<p class="muted">${rc ? 'No match found.' : ''}</p>`}
        ${rc?.apc?.length ? `<h3 style="margin-top:1rem">OpenAPC</h3><p>${rc.apc.map(a => esc(`${a.institution} ${a.period}: € ${a.euro} (${a.publisher}${a.is_hybrid ? ', hybrid' : ''})`)).join('<br>')}</p>` : ''}
        ${rc?.suggestions?.length ? rc.suggestions.map(s => `<div class="durf-callout" data-tone="good" style="margin-top:1rem">
            <p><strong>Enrich ${link(s.url, 'the record in ' + (s.institution || s.repository))}</strong></p>
            <ul>${s.items.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`).join('') : ''}
        ${rc && !cris.length && rc.matches.length ? '<div class="durf-callout" data-tone="warn" style="margin-top:1rem"><p>Not found in the CRIS index: it may be missing from the repositories in the ORI DuckLake, or the title differs too much.</p></div>' : ''}
        ${rc?.notes?.length ? `<p class="muted" style="margin-top:.75rem">${rc.notes.map(esc).join('<br>')}</p>` : ''}
      </div>
    </div>
    <details style="margin-top:1rem"><summary class="muted">JSON</summary><pre class="json">${esc(JSON.stringify({ metadata: r, reconciliation: rc }, null, 2))}</pre></details>`;
}

function renderResults() {
  $('#result-list').innerHTML = '';
  $('#results-empty').hidden = items.some(i => i.record || i.error);
  items.filter(i => i.record || i.error).forEach(renderResult);
}

// ------------------------------------------------------------------ exports

$$('[data-export]').forEach(b => b.addEventListener('click', () => {
  const done = items.filter(i => i.record);
  const stamp = new Date().toISOString().slice(0, 10);
  const kind = b.dataset.export;
  if (kind === 'json') download(`metadata-${stamp}.json`, toJson(done), 'application/json');
  if (kind === 'csv') download(`metadata-${stamp}.csv`, toCsv(done), 'text/csv');
  if (kind === 'bib') download(`metadata-${stamp}.bib`, toBibtex(done), 'application/x-bibtex');
  if (kind === 'ris') download(`metadata-${stamp}.ris`, toRis(done), 'application/x-research-info-systems');
}));

// ------------------------------------------------------------------ start

writeForm();
renderQueue();
if (opts.engine !== 'browser') checkBibr();
crisIndexInfo().then(i => {
  $('#index-info').textContent = `CRIS index: ${i.records.toLocaleString('en-GB')} records from ${i.repositories.length} repositories, ORI DuckLake snapshot ${i.snapshot}, built ${i.built}.`;
}).catch(e => { $('#index-info').textContent = 'The CRIS index could not be loaded: ' + e.message; });
