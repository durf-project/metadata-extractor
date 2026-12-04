"""Build the OpenAlex and OpenAIRE routes of the full text capture tool, from the ORI DuckLake.

For every record without an institutional PDF that has a DOI (data/cache/gaps.parquet, written by
scripts/build_fill_index.py), find the open access copies OpenAlex and OpenAIRE know:

  OpenAlex  lake.openalex.works: OpenAlex's best open access location (PDF or landing page, version,
            licence, host and whether it is a journal or a repository) and the OA status.
  OpenAIRE  lake.openaire.publications: the instances with open access rights (URLs, licence,
            open access route).

Both tables are large (553 and 200 GB), so the script reads them the DuckLake way: one Parquet
data file at a time (from the DuckLake catalog), only the columns it needs (DOI, and the open
access fields), joined with the DOIs of the gaps, so only matching rows are kept. Files run in
parallel, and each file's result is cached in data/cache/<source>/, so an interrupted run resumes.
On the build machine: OpenAlex about 1 s per file (732 files), OpenAIRE about 60 s per file
(115 files, 4 at a time).

Writes data/oa/openalex.parquet, data/oa/openaire.parquet and data/oa/index.json.

    uv run scripts/build_oa_index.py            (after scripts/build_fill_index.py)
"""
# /// script
# requires-python = ">=3.10"
# dependencies = ["duckdb>=1.4"]
# ///
import duckdb, json, pathlib, sys, time
from concurrent.futures import ProcessPoolExecutor, as_completed

LAKE = "https://objectstore.surf.nl/cea01a7216d64348b7e51e5f3fc1901d:sprouts/catalog.ducklake"
ROOT = pathlib.Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "cache"
GAPS = CACHE / "gaps.parquet"
OUT = ROOT / "data" / "oa"

# per data file: the open access information of the works whose DOI is one of the gaps
QUERIES = {
    "openalex": """
      SELECT lower(replace(w.doi, 'https://doi.org/', '')) AS doi, w.id AS openalex, w.open_access.oa_status AS oa_status,
        w.best_oa_location.pdf_url AS pdf_url, w.best_oa_location.landing_page_url AS landing,
        w.best_oa_location.version AS version, w.best_oa_location.license AS licence,
        w.best_oa_location.source.display_name AS host, w.best_oa_location.source.type AS host_type,
        w.locations_count AS locations
      FROM read_parquet('{file}') w SEMI JOIN g ON w.doi = 'https://doi.org/' || g.doi
      WHERE w.open_access.is_oa""",
    "openaire": """
      WITH p AS (SELECT id, bestAccessRight.label AS best, pids, instances FROM read_parquet('{file}')),
      d AS (SELECT p.id, p.best, p.instances, lower(x.value) AS doi FROM p, UNNEST(p.pids) AS t(x) WHERE x.scheme = 'doi')
      SELECT d.doi, d.id AS openaire, d.best,
        list_transform(list_filter(d.instances, lambda i: i.accessRight.code = 'c_abf2'),
          lambda i: {{'urls': i.urls, 'licence': i.license, 'route': i.accessRight.openAccessRoute}}) AS open
      FROM d SEMI JOIN g ON d.doi = g.doi""",
}
TABLES = {"openalex": "works", "openaire": "publications"}
WORKERS, MEMORY, THREADS = 3, "2GB", 4   # per worker; fine for a machine with 16 GB

_con = None
DATES = {}


def _init():
    global _con
    _con = duckdb.connect()
    for ext in ("ducklake", "httpfs"):
        _con.execute(f"LOAD {ext}")
    # several workers share the machine: bound each one's memory and threads
    _con.execute(f"SET memory_limit = '{MEMORY}'; SET threads = {THREADS}; SET preserve_insertion_order = false")
    _con.execute(f"CREATE TABLE g AS SELECT DISTINCT doi FROM '{GAPS}'")


def _one(source, file):
    out = CACHE / source / (pathlib.Path(file).stem + ".parquet")
    if out.exists():
        return out, 0, 0.0
    t = time.time()
    for attempt in range(3):
        try:
            tmp = out.with_suffix(".tmp")
            _con.execute(f"COPY ({QUERIES[source].format(file=file)}) TO '{tmp}' (FORMAT parquet)")
            tmp.rename(out)
            n = _con.execute(f"SELECT count(*) FROM '{out}'").fetchone()[0]
            return out, n, time.time() - t
        except Exception as e:
            err = e
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"{file}: {err}")


def fetch(source, workers):
    con = duckdb.connect()
    for ext in ("ducklake", "httpfs"):
        con.execute(f"INSTALL {ext}; LOAD {ext}")
    con.execute(f"ATTACH 'ducklake:{LAKE}' AS lake (READ_ONLY)")
    files = [r[0] for r in con.execute(f"SELECT data_file FROM ducklake_list_files('lake', '{TABLES[source]}', schema => '{source}')").fetchall()]
    snapshot = con.execute("SELECT max(snapshot_id) FROM ducklake_snapshots('lake')").fetchone()[0]
    # how recent the source's own data is (its last update date, from a few data files)
    date_col = {"openalex": "updated_date", "openaire": "dateOfCollection"}[source]
    DATES[source] = str(max(con.execute(f"SELECT max({date_col}) FROM read_parquet('{f}')").fetchone()[0] for f in files[:: max(1, len(files) // 8)]))[:10]
    (CACHE / source).mkdir(parents=True, exist_ok=True)
    t, done, rows = time.time(), 0, 0
    with ProcessPoolExecutor(workers, initializer=_init) as pool:
        for fut in as_completed([pool.submit(_one, source, f) for f in files]):
            _, n, _ = fut.result()
            done += 1
            rows += n
            if done % max(1, len(files) // 20) == 0 or done == len(files):
                print(f"  {source}: {done} of {len(files)} files, {rows} new rows, {round(time.time() - t)} s", flush=True)
    return snapshot


def build():
    policy = json.loads((ROOT / "scripts" / "theme3_policy.json").read_text())
    con = duckdb.connect()
    con.execute("CREATE TABLE host_rules(repository VARCHAR, domain VARCHAR)")
    con.executemany("INSERT INTO host_rules VALUES (?, ?)", [(r, d) for r, ds in policy["institutional_domains"].items() for d in ds])
    OUT.mkdir(parents=True, exist_ok=True)
    own = lambda url: f"""EXISTS (SELECT 1 FROM host_rules h WHERE h.repository = g.repository
        AND lower(regexp_extract({url}, '(?i)^https?://([a-z0-9.-]+)', 1)) LIKE '%' || h.domain)"""
    looks_pdf = r"regexp_matches(u, '(?i)(\.pdf($|[?#])|/files/|/bitstream/|/download|type=printable|/pdf/|pdfdirect)')"
    # OpenAlex: one row per gap record
    con.execute(f"""
    COPY (
      WITH o AS (SELECT * FROM read_parquet('{CACHE}/openalex/*.parquet') QUALIFY row_number() OVER (PARTITION BY doi ORDER BY pdf_url IS NULL, openalex) = 1)
      SELECT g.repository, g.rid, g.title, g.doi, g.year, g.type, g.publisher, g.landing AS record_url, g.doi_shared,
        o.openalex, coalesce(o.oa_status, 'unknown') AS oa_status, o.pdf_url, coalesce(o.pdf_url, o.landing) AS url, o.pdf_url IS NOT NULL AS is_pdf,
        coalesce(o.host, 'Unknown host') AS host, coalesce(o.host_type, 'unknown') AS host_type,
        coalesce(o.version, 'unknown') AS version, coalesce(o.licence, 'no licence') AS licence, o.locations AS copies,
        {own('coalesce(o.pdf_url, o.landing)')} AS own_repository
      FROM '{GAPS}' g JOIN o USING (doi) WHERE coalesce(o.pdf_url, o.landing) IS NOT NULL
      ORDER BY g.repository, g.year DESC NULLS LAST, g.rid
    ) TO '{OUT / 'openalex.parquet'}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000)""")
    # OpenAIRE: the open instances, one URL per gap record (a PDF link first), with licence and route
    con.execute(f"""
    COPY (
      WITH x AS (SELECT * FROM read_parquet('{CACHE}/openaire/*.parquet') QUALIFY row_number() OVER (PARTITION BY doi ORDER BY len(open) DESC, openaire) = 1),
      u AS (SELECT x.doi, x.openaire, x.best, i.licence, i.route, u
            FROM x, UNNEST(x.open) AS t(i), UNNEST(i.urls) AS s(u)),
      lic AS (SELECT *, {looks_pdf} AS is_pdf,
        CASE WHEN regexp_matches(lower(coalesce(licence, '')), 'licenses/(by[a-z-]*)') THEN 'cc-' || regexp_extract(lower(licence), 'licenses/(by[a-z-]*)', 1)
             WHEN regexp_matches(lower(coalesce(licence, '')), '^cc[ -]') THEN regexp_replace(trim(lower(licence)), '[ _]+', '-', 'g')
             WHEN regexp_matches(lower(coalesce(licence, '')), 'publicdomain') THEN 'public-domain'
             WHEN licence IS NULL THEN 'no licence' ELSE 'other' END AS lic
        FROM u),
      best AS (SELECT * , count(*) OVER (PARTITION BY doi) AS links FROM lic
               QUALIFY row_number() OVER (PARTITION BY doi ORDER BY is_pdf DESC, lic LIKE 'cc%' DESC, u) = 1)
      SELECT g.repository, g.rid, g.title, g.doi, g.year, g.type, g.publisher, g.landing AS record_url, g.doi_shared,
        b.openaire, coalesce(b.route, 'unknown') AS oa_status, CASE WHEN b.is_pdf THEN b.u END AS pdf_url, b.u AS url, b.is_pdf,
        coalesce(lower(regexp_extract(b.u, '(?i)^https?://(?:www\\.)?([a-z0-9.-]+)', 1)), 'unknown') AS host, b.lic AS licence, b.links AS copies,
        {own('b.u')} AS own_repository
      FROM '{GAPS}' g JOIN best b USING (doi)
      ORDER BY g.repository, g.year DESC NULLS LAST, g.rid
    ) TO '{OUT / 'openaire.parquet'}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000)""")
    stats = con.execute(f"""
      SELECT g.repository, count(DISTINCT g.rid) AS with_doi,
        (SELECT count(DISTINCT rid) FROM '{OUT / 'openalex.parquet'}' a WHERE a.repository = g.repository) AS openalex_copy,
        (SELECT count(DISTINCT rid) FROM '{OUT / 'openalex.parquet'}' a WHERE a.repository = g.repository AND a.is_pdf) AS openalex_pdf,
        (SELECT count(DISTINCT rid) FROM '{OUT / 'openaire.parquet'}' a WHERE a.repository = g.repository) AS openaire_copy,
        (SELECT count(DISTINCT rid) FROM '{OUT / 'openaire.parquet'}' a WHERE a.repository = g.repository AND a.is_pdf) AS openaire_pdf
      FROM '{GAPS}' g GROUP BY 1 ORDER BY 1""").fetchall()
    return stats


if __name__ == "__main__":
    only = sys.argv[1:] or ["openalex", "openaire"]
    snapshots = {}
    for source in only:
        print("fetching", source, flush=True)
        snapshots[source] = fetch(source, workers=WORKERS)
    stats = build()
    (OUT / "index.json").write_text(json.dumps({
        "source": LAKE, "tables": ["openalex.works", "openaire.publications"], "snapshot": max(snapshots.values()) if snapshots else None,
        "built": time.strftime("%Y-%m-%d"),
        "data_dates": DATES,
        "rule": "records without an institutional PDF, with a DOI; open access copies in OpenAlex (best OA location) and OpenAIRE (open instances)",
        "files": {"openalex": ["openalex.parquet"], "openaire": ["openaire.parquet"]},
        "repositories": [dict(zip(["repository", "without_pdf_with_doi", "openalex_copy", "openalex_pdf", "openaire_copy", "openaire_pdf"], s)) for s in stats],
    }, indent=1) + "\n")
    for s in stats:
        print(s)
    for f in sorted(OUT.glob("*.parquet")):
        print(f.name, round(f.stat().st_size / 1e6, 1), "MB")
