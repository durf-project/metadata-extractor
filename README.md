# DURF metadata extractor (proof of concept)

Upload PDFs from your repository or CRIS, get their metadata back, and see which existing
records and identifiers they belong to in the [ORI DuckLake](https://github.com/surf-ori/ducklake-overview):
CRIS records, OpenAlex and OpenAIRE works, ORCID iDs, ROR IDs, funders and OpenAPC.
For each CRIS record that is found, the page lists what the PDF could add: the full text
itself, a missing DOI, ORCID iDs, funding.

**Live:** https://durf-project.github.io/metadata-extractor/

This fits the DURF goals: richer metadata (theme 2) and more full text in Dutch
repositories (theme 3), made from the PDFs that are already in the repository or CRIS.

## Full text capture

**Live:** https://durf-project.github.io/metadata-extractor/fulltext/

A second tool, for DURF theme 3. It fills the records in your repository that have no PDF with
the PDF a co-authoring institution already has in its repository. This is section 2a of the
[theme 3 dashboard storyboard v1.1.1](https://github.com/durf-project/dashboards/blob/main/notebooks/03-full-text-capture/STORYBOARD-v1.1.1.md).

1. **Choose your repository.** The page shows how many records have no institutional PDF, how
   many of those have one in another Dutch repository, and in which repositories they are.
2. **Choose what to fill**, with facets: year, publication type, publisher, the repository with
   the PDF, the file's access there (open or embargoed), the match basis and Taverne. Start with
   a random test selection.
3. **Get the PDFs** with a download script (macOS/Linux or Windows), or the list as CSV. The script
   names each file after *your* record, `repository__record__1.pdf`.
4. **Check them in the metadata extractor.** Drop the PDFs there: it recognises your record from
   the file name and shows whether the title, authors and DOI in the PDF match it. If the PDF is
   clearly another publication, it warns you not to deposit it.
5. **Check the rights and deposit:** keep the access, licence and any embargo of the file in the
   other repository.

**Three routes, as tabs on the same page:**

| Tab | Where the copy comes from | Source in the ORI DuckLake |
| --- | --- | --- |
| **Dutch repositories** | the repository of a co-authoring Dutch institution | `cris.publications` (`data/fill/`) |
| **OpenAlex** | OpenAlex's best open access copy: at the publisher (gold, hybrid, bronze, diamond) or in a repository anywhere (green), with version and licence | `openalex.works` (`data/oa/openalex.parquet`) |
| **OpenAIRE** | an open access instance in the OpenAIRE Graph, with licence and open access route | `openaire.publications` (`data/oa/openaire.parquet`) |

**Everything comes from the ORI DuckLake, not from APIs.** `scripts/build_oa_index.py` queries
`openalex.works` (553 GB) and `openaire.publications` (200 GB) with DuckDB, the DuckLake way:
- **one Parquet data file at a time**, from the DuckLake catalog (`ducklake_list_files`);
- **only the columns it needs:** the DOI and the open access fields, through struct projection
  (for example `best_oa_location.pdf_url`, or the instances' access rights, URLs and licences);
- **only the matching rows:** a semi join with the DOIs of the records without a PDF.

Each file's result is cached in `data/cache/` (not committed), so a run can resume.

Timings on the build machine:
- OpenAlex: about 1 second per file (732 files);
- OpenAIRE: about a minute per file (115 files, 3 at a time), because the instances are large.

A single query over the whole table hung, so going file by file is also what makes it work.

**First run (DuckLake snapshot 740):** 565,512 records without a PDF have a DOI.
- OpenAlex knows an open access copy for 135,418 of them, from OpenAlex data of December 2025.
- OpenAIRE has an open instance for 287,360 of them, from OpenAIRE data of November 2025.

The DuckLake copies are from a fixed date, so works from 2026 and copies that opened later are
missing. A lookup in the live OpenAlex API (December 2026) found about twice as many open copies.
Refreshing OpenAlex and OpenAIRE in the DuckLake brings the tool up to date. The page shows the
data date of each source.

The OpenAlex and OpenAIRE tabs show the rights to check before depositing: version
(published, accepted, submitted; OpenAlex only), licence (CC or none) and open access status. A
copy in your *own* repository that the harvest does not count as an institutional PDF is
flagged: check your harvest.

**The rules** are those of the theme 3 dashboard:
- an institutional PDF is a PDF hosted by the institution itself;
- a publication is the same if it has the same DOI or, without a DOI match, the same normalised
  title, year and full list of author surnames.

**Built by** `scripts/build_fill_index.py`, which writes `data/fill/` (18 MB). It needs the file
index, so run `scripts/build_files_index.py` first.

**The first run (DuckLake snapshot 740):** 92,437 records in 18 repositories can be filled, and
84,400 of them have an open access file at the source. Two things to know:
- Many of VUmc's 30,380 come from Amsterdam UMC, the same organisation.
- PDFs can be other versions than your record describes, and a few DOIs are shared by several
  records. Both are flagged; check before you deposit.

## Using it

1. Choose a **profile**, or set the options yourself. Changing an option turns the profile into
   *Custom*. Settings are remembered in your browser; an API key is never stored.

   | Profile | Extraction | Reconciliation |
   | --- | --- | --- |
   | **Fast** | the browser (pdf.js), first 2 pages | exact only: DOI or Handle in CRIS, DOI in OpenAlex |
   | **Balanced** (default) | bibr with local models when it runs, otherwise the browser | DOI and title in CRIS, OpenAlex and OpenAIRE; ORCID, ROR, funders |
   | **Accurate** | bibr in full mode (an LLM, for example the SURF AI Hub), references checked in Crossref | everything, including OpenAPC |

2. Add PDFs, in one of two ways:
   - **Upload files**: drop one or more PDFs (bulk works: files run two or three at a time). The
     `.json` output of `bibr chew` or `bibr batch` works too.
   - **From your repository**: choose a repository and see which PDFs it holds, from the ORI
     DuckLake. A PDF counts if it is hosted by the institution itself, the same rule as the
     theme 3 dashboard.
     - Facets with counts narrow the selection: publication year, publication type, publisher,
       access of the record and of the file.
     - Start with a **random test selection** (10 by default; *Another sample* draws a new one).
     - *Fetch and process* tries to download the PDFs in the page. Most repositories do not allow
       that (CORS) or block automatic downloads. Then download a script (macOS/Linux or Windows)
       that saves the PDFs as `repository__record__n.pdf`, and drop those files here or run
       `bibr batch` on them. The page recognises the record each file came from, and the
       suggestions are about that record.

   Then click **Extract and link**.
3. Each file gets a result card: the extracted metadata with where each field came from, the
   linked records with a score and the basis of the match (DOI, Handle, DOI via OpenAIRE,
   title + first author), the DuckLake query for each full record, and the enrichment suggestions.
4. Export everything as **JSON**, one row per file as **CSV**, or the metadata as **BibTeX** or **RIS**.

With the browser engine the PDF never leaves your computer. Only the extracted title, DOI and
affiliations go to OpenAlex, OpenAIRE and ROR for matching. With bibr the PDF goes to the bibr
server you point the page to.

## How it works

```
PDF ──► extraction ───────────────────────► record ──► reconciliation ───────────────► matches + suggestions
        browser: pdf.js + heuristics                   1. DOI / Handle → CRIS (exact)
        bibr serve: local models or LLM                2. OpenAlex, OpenAIRE: DOI, else title
                                                       3. a DOI found that way → CRIS
                                                       4. CRIS by title (fuzzy)
                                                       5. authors → ORCID, affiliations → ROR,
                                                          funders/projects, OpenAPC
```

### Extraction

- **Browser** (`js/extract.js`). [pdf.js](https://mozilla.github.io/pdf.js/) reads the PDF's
  own metadata (Info, XMP) and the text of the first pages. Heuristics then pick out:
  - the title (the largest text on page 1) and the authors (the lines under it);
  - the DOI (from the metadata or page 1, not from the reference list), the Handle and ORCID iDs;
  - the year, ISSN, abstract, keywords, affiliations and the funding statement.

  It is fast and private, and good enough to find the record. A scanned PDF without a text layer is flagged.
- **bibr** ([bibr.org](https://bibr.org), from scienceverse). The page talks to `bibr serve`
  over HTTP (`POST /papers/extract`). It returns title, authors with ORCID, affiliations already
  matched to ROR, funding, keywords, journal details and the reference list, and also reads DOCX,
  JATS XML, HTML and ePub. *Fast* mode uses local models only. *Full* mode lets an LLM read what
  the models are unsure of.

### Reconciliation (`js/reconcile.js`)

- **CRIS** (`cris.publications` in the ORI DuckLake, 2.4 million records from 18 Dutch
  repositories). The page queries a compact index of this table, built by
  `scripts/build_cris_index.py` and stored in `data/cris/`. It runs with
  [DuckDB-WASM](https://duckdb.org/docs/api/wasm/overview) in the browser.
  - The index is sorted on a normalised title key. A title lookup reads only a few row groups;
    a DOI or Handle lookup reads only those columns.
  - The title match is fuzzy: word overlap plus character bigrams, a bonus when the first author
    matches, a penalty when the year differs. A score of 85% or more counts as the same publication;
    70% or more is shown as possible. Only an identical title scores 100%.
- **OpenAlex and OpenAIRE.** The page uses their public APIs. The OpenAlex work IDs and OpenAIRE
  IDs are the keys of `openalex.works` and `openaire.publications` in the DuckLake, so every match
  shows the DuckLake query for the full record.
  - Why not query the DuckLake for these directly? `openalex.works` alone is 553 GB in 732 Parquet
    files. A DOI lookup there means scanning the whole DOI column, which takes minutes even on a
    server and is not possible in a browser. See *Next steps*.
- **ROR** through the ROR affiliation-matching API, for affiliations bibr has not matched already.
- **OpenAPC** straight from the DuckLake (`openapc.apc`, small): the page attaches the DuckLake
  catalog in DuckDB-WASM.

## Connections: bibr, the LLM provider and Hugging Face

The page shows this in *Settings → Connections*, with the commands filled in for you.

| What | Needed for | Where it runs |
| --- | --- | --- |
| **bibr server** (`http://127.0.0.1:8000`) | the bibr engine (profiles Balanced and Accurate) | on your own computer: `bibr serve` |
| **LLM provider**: an OpenAI-compatible address, an API key, a model. By default the SURF AI Hub, `https://api.willma.surf.nl/v1` | bibr's full mode (profile Accurate), and optionally the LLM check of the browser engine | bibr calls it, not the page: the SURF AI Hub does not accept calls from web pages (no CORS headers). The page's own LLM check works only with providers that allow that, such as a local LM Studio or Ollama. |
| **Hugging Face**: nothing to fill in | bibr's own small models: layout (PP-DocLayout), sentence splitting, section and paper classifiers, front-matter tagger, statement tagger, reference segmenter and reference parser, all from `scienceverse/bibr-*` plus `segment-any-text/sat-6l-sm`. bibr needs 8 of them (about 1.2 GB) in every mode, also with an LLM: the LLM only reads what these models are unsure of. Fast mode adds the front-matter tagger (9 models, about 1.5 GB). | bibr downloads them once on its first run, without an account or key, and works offline after that. The browser engine needs none of it. |

The API key is kept only for the browser tab (`sessionStorage`) and is never stored or sent
anywhere except to the provider. It is put in the setup commands only when you tick that box.

## Running bibr, with the SURF AI Hub

```bash
uv tool install --python 3.12 'bibr[serve]'   # [serve] adds the HTTP server; the first run downloads the models
bibr doctor                               # checks the installation
CORS_ORIGINS=https://durf-project.github.io bibr serve --fast      # local models only
```

Then keep the bibr address in the page at `http://127.0.0.1:8000`. The dot next to it turns green.
`CORS_ORIGINS` lets this page, and no other website, use your bibr server.

**The SURF AI Hub as bibr's LLM.** The SURF AI Hub (`api.willma.surf.nl`) has an
OpenAI-compatible API (`/v1/chat/completions`, key as `Authorization: Bearer`), so bibr can use it
as a custom OpenAI-compatible endpoint. Run `bibr setup` and choose an OpenAI-compatible endpoint,
or put this in bibr's `.env`:

```bash
LLM_PROVIDER=openai
LLM_BASE_URL=https://api.willma.surf.nl/v1
LLM_API_KEY=<your SURF AI Hub key>
LLM_MODEL=<a model listed by GET https://api.willma.surf.nl/v1/models>
```

Then start bibr with `--full` and choose the **Accurate** profile. The text then stays within SURF
infrastructure. The browser cannot call the SURF AI Hub itself: its API does not allow requests
from other websites (CORS), and the key would be exposed in the page. bibr is the right place for it.

## Refreshing the indexes

```bash
uv run scripts/build_cris_index.py     # about a minute; reads cris.publications from the DuckLake
uv run scripts/build_files_index.py    # about two minutes; data/files (2 files, 65 MB together)
```

This writes `data/cris/part-*.parquet` (three files of about 65 MB, under GitHub's 100 MB limit)
and `data/cris/index.json` (snapshot, record count, and per repository the institution, ROR, OAI
prefix and landing-page URL template). Commit both. Each refresh adds about 200 MB to the git
history, so refresh when the DuckLake has a new CRIS harvest, not more often.

## Repository layout

| Path | What |
| --- | --- |
| `index.html` | the page (DURF design system) |
| `js/app.js` | settings, profiles, queue, results |
| `js/extract.js` | browser extraction (pdf.js) and the bibr client |
| `js/reconcile.js` | CRIS index (DuckDB-WASM), OpenAlex, OpenAIRE, ROR, OpenAPC, suggestions |
| `fulltext/index.html` | the full text capture tool |
| `data/oa/`, `scripts/build_oa_index.py` | its OpenAlex and OpenAIRE routes, from `openalex.works` and `openaire.publications` in the DuckLake (per-file results cached in `data/cache/`, not committed) |
| `data/fill/`, `scripts/build_fill_index.py` | its index: records without an institutional PDF that have one in another repository |
| `js/repo.js` | *From your repository*: file index, facets, test selection, download scripts |
| `data/files/` | the file index: the institutional PDFs per repository |
| `scripts/build_files_index.py` | builds the file index from the ORI DuckLake, with the theme 3 rule (`scripts/theme3_policy.json`: institutional domains and publisher aliases from the theme 3 dashboard v1.1) |
| `js/export.js`, `js/util.js` | JSON, CSV, BibTeX, RIS; normalising and title similarity |
| `data/cris/` | the CRIS index |
| `scripts/build_cris_index.py` | builds the CRIS index from the ORI DuckLake |
| `lib/` | pdf.js 4.10.38 and DuckDB-WASM 1.33.1-dev57.0 (with Apache Arrow), vendored so the page needs no CDN; see `lib/README.md` |

The page is static: GitHub Pages serves `main` from the root. No build step.

## Answers to the open questions

- **Does the SURF AI Hub have an OpenAI-compatible API, so `bibr setup` can use it?** Yes.
  `https://api.willma.surf.nl/openapi.json` lists `/v1/chat/completions`, `/v1/completions`,
  `/v1/embeddings` and `/v1/models`, with the key as `X-API-KEY` or `Authorization: Bearer`.
  That is what bibr's OpenAI-compatible provider expects (`LLM_BASE_URL`, `LLM_API_KEY`). Not yet
  tested with a real key: which models suit bibr is the first thing to try.
- **Reconciliation: only DOI, or also fuzzy on title and author?** Both. DOI and Handle first;
  without them a fuzzy title match with first author and year, in CRIS, OpenAlex and OpenAIRE. A
  DOI found that way is shown as *possible*, with a warning to check the version (it can be a
  preprint DOI).
- **Who builds this?** The DURF partners, in the durf-project GitHub organisation, on the DURF
  design system.

## Tested

With three test PDFs made from real CRIS records (`research.vu.nl`, `pure.uva.nl`, `pure.tue.nl`),
in headless Chromium:

| Case | Result |
| --- | --- |
| DOI printed in the PDF | CRIS record found by DOI (100%), plus the OpenAIRE work |
| no DOI | CRIS record found by title + first author (100%); OpenAIRE work by title, with its DOI as a possible DOI |
| no DOI, title worded differently ("The compound…" for "A compound…") | CRIS record found through the DOI OpenAIRE gave (100%); with OpenAIRE switched off, by title + first author (99%) |

Each run took 10 to 16 seconds for the three files, with the Balanced profile on the browser
engine.

*From your repository*, tested with pure.tue.nl:
- It holds 64,026 PDFs in 62,285 records. The facets load in about 8 seconds the first time,
  including DuckDB itself.
- Filters combine: 2023 + journal article gives 2,100 PDFs.
- A random test selection of 5 changes with *Another sample*, and the download script names the
  files `pure.tue.nl__<record>__1.pdf`.
- A PDF dropped with such a name was linked to its own CRIS record ("the record this PDF came
  from"). The page also flagged that its title differs from the record.
- Fetching the PDFs in the page did not work from the build environment; the page then points to
  the script.

**With bibr** (`bibr serve --fast --ocr text-layer`, version 0.9.3, local models from Hugging Face),
the three test files took 37 seconds. Title, authors and abstract came from bibr, and all three
were linked to the right CRIS record. **OpenAlex** works as well. It added ORCID iDs and funders.
For the UvA record without a DOI it found the DOI of the published journal article, which the page
shows as a possible DOI to check. Note: `bibr serve` needs the extra `[serve]`, hence
`uv tool install --python 3.12 'bibr[serve]'`.

## Limitations and next steps

- **Heuristics.** The browser engine guesses authors and the abstract from the layout. It does well
  on standard article layouts and less well on theses, reports and books. Use bibr for those.
- **The CRIS index** covers what the DuckLake harvested: 18 repositories. WUR, Leiden, TU Delft
  and Radboud are missing, as in the theme 3 dashboard.
- **OpenAlex and OpenAIRE in the DuckLake.** To match against the DuckLake itself instead of the
  APIs, build a small index of the Dutch part of `openalex.works` and `openaire.publications`
  (DOI, title key, IDs), like the CRIS index. That is a one-off scan of a few hundred GB, best done
  next to the object store.
- **Batch runs.** For a whole repository, use `bibr batch` (resumable) and reconcile the JSON
  output with the same rules in DuckDB. That could be a script in this repository.
- **Writing back.** The suggestions are for a person to check. A next step could export them in a
  form a CRIS can import, for example a CSV per repository.
