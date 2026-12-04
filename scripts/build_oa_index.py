"""Build the OpenAlex route of the full text capture tool.

For every record without an institutional PDF that has a DOI (data/cache/gaps.parquet, written by
scripts/build_fill_index.py), look the DOI up in OpenAlex and keep the best open access copy it
knows: a PDF if there is one, otherwise the landing page, with where it is hosted (journal or
repository), its version (published, accepted, submitted) and its licence. Those decide whether
you may deposit it.

The DuckLake has OpenAlex as well (openalex.works), but that table is 553 GB without a usable sort
on DOI, so the DOIs are looked up through the OpenAlex API, 50 per request, which takes about
half an hour for all Dutch repositories. Answers are cached in data/cache/openalex.jsonl, so a
rerun only asks for DOIs it has not seen.

Writes data/oa/openalex.parquet (sorted by repository) and data/oa/index.json.

    uv run scripts/build_oa_index.py            (after scripts/build_fill_index.py)
"""
# /// script
# requires-python = ">=3.10"
# dependencies = ["duckdb>=1.4"]
# ///
import duckdb, json, pathlib, time, urllib.parse, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor

ROOT = pathlib.Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "cache"
OUT = ROOT / "data" / "oa"
API = "https://api.openalex.org/works"
FIELDS = "id,doi,open_access,best_oa_location,locations"
policy = json.loads((ROOT / "scripts" / "theme3_policy.json").read_text())

con = duckdb.connect()
dois = [r[0] for r in con.execute(f"SELECT DISTINCT doi FROM '{CACHE / 'gaps.parquet'}' ORDER BY 1").fetchall()]
done = set()
jsonl = CACHE / "openalex.jsonl"
if jsonl.exists():
    for line in jsonl.open():
        done.add(json.loads(line)["q"])
todo = [d for d in dois if d not in done]
print(f"{len(dois)} DOIs, {len(done)} cached, {len(todo)} to look up")


def slim(loc):
    if not loc:
        return None
    src = loc.get("source") or {}
    return {"pdf": loc.get("pdf_url"), "landing": loc.get("landing_page_url"), "oa": loc.get("is_oa"),
            "version": loc.get("version"), "license": loc.get("license"),
            "host": src.get("display_name"), "host_type": src.get("type")}


def fetch(batch):
    # a DOI with a "|" or "," would break the OR filter; those few are looked up one by one
    simple = [d for d in batch if not any(c in d for c in "|,")]
    out = []
    for group in ([simple] if simple else []) + [[d] for d in batch if d not in simple]:
        url = f"{API}?filter=doi:{urllib.parse.quote('|'.join(group), safe='/|:')}&per-page=50&select={FIELDS}"
        for attempt in range(5):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "DURF-fulltext-capture"}), timeout=60) as r:
                    res = json.load(r)["results"]
                break
            except urllib.error.HTTPError as e:
                if e.code == 400:
                    res = []
                    break
                time.sleep(2 ** attempt)
            except Exception:
                time.sleep(2 ** attempt)
        else:
            raise RuntimeError("OpenAlex keeps failing for " + url)
        found = {(w.get("doi") or "").replace("https://doi.org/", "").lower(): w for w in res}
        for d in group:
            w = found.get(d)
            out.append({"q": d, "id": w and w["id"], "oa_status": w and (w.get("open_access") or {}).get("oa_status"),
                        "best": slim(w and w.get("best_oa_location")),
                        "locations": [slim(l) for l in (w or {}).get("locations") or [] if l.get("is_oa")]})
    return out


t = time.time()
with jsonl.open("a") as f, ThreadPoolExecutor(4) as pool:
    batches = [todo[i:i + 50] for i in range(0, len(todo), 50)]
    for n, rows in enumerate(pool.map(fetch, batches), 1):
        for row in rows:
            f.write(json.dumps(row) + "\n")
        if n % 200 == 0:
            f.flush()
            print(f"  {n * 50} of {len(todo)} in {round(time.time() - t)} s")

# the best copy per DOI: a PDF before a landing page, published before accepted before submitted,
# an open licence before none; locations in the record's own repository are flagged
VERSION = {"publishedVersion": 0, "acceptedVersion": 1, "submittedVersion": 2}
rows = []
for line in jsonl.open():
    a = json.loads(line)
    locs = [l for l in a["locations"] if l and (l["pdf"] or l["landing"])]
    if not locs:
        continue
    locs.sort(key=lambda l: (l["pdf"] is None, VERSION.get(l["version"], 3), not (l["license"] or "").startswith("cc"), l["host_type"] != "journal"))
    b = locs[0]
    rows.append((a["q"], a["id"], a["oa_status"], b["pdf"], b["landing"], b["host"], b["host_type"], b["version"], b["license"], len(locs),
                 json.dumps([[l["pdf"] or l["landing"], l["host"], l["host_type"], l["version"], l["license"]] for l in locs[:8]])))
con.execute("""CREATE TABLE oa(doi VARCHAR, openalex VARCHAR, oa_status VARCHAR, pdf_url VARCHAR, landing VARCHAR, host VARCHAR,
  host_type VARCHAR, version VARCHAR, licence VARCHAR, copies INTEGER, all_copies VARCHAR)""")
con.executemany("INSERT INTO oa VALUES (?,?,?,?,?,?,?,?,?,?,?)", rows)
con.execute("CREATE TABLE host_rules(repository VARCHAR, domain VARCHAR)")
con.executemany("INSERT INTO host_rules VALUES (?, ?)", [(r, d) for r, ds in policy["institutional_domains"].items() for d in ds])

OUT.mkdir(parents=True, exist_ok=True)
con.execute(f"""
COPY (
  SELECT g.repository, g.rid, g.title, g.doi, g.year, g.type, g.publisher, g.landing AS record_url, g.doi_shared,
    o.openalex, coalesce(o.oa_status, 'unknown') AS oa_status, o.pdf_url, coalesce(o.pdf_url, o.landing) AS url, o.pdf_url IS NOT NULL AS is_pdf,
    coalesce(o.host, 'Unknown host') AS host, coalesce(o.host_type, 'unknown') AS host_type,
    coalesce(o.version, 'unknown') AS version, coalesce(o.licence, 'no licence') AS licence, o.copies,
    EXISTS (SELECT 1 FROM host_rules h WHERE h.repository = g.repository
            AND lower(regexp_extract(coalesce(o.pdf_url, o.landing), '(?i)^https?://([a-z0-9.-]+)', 1)) LIKE '%' || h.domain) AS own_repository
  FROM '{CACHE / 'gaps.parquet'}' g JOIN oa o USING (doi)
  ORDER BY g.repository, g.year DESC NULLS LAST, g.rid
) TO '{OUT / 'openalex.parquet'}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000)""")
stats = con.execute(f"""
  SELECT g.repository, count(DISTINCT g.rid) AS with_doi,
    count(DISTINCT g.rid) FILTER (WHERE o.doi IS NOT NULL) AS found,
    count(DISTINCT g.rid) FILTER (WHERE o.pdf_url IS NOT NULL) AS with_pdf
  FROM '{CACHE / 'gaps.parquet'}' g LEFT JOIN oa o USING (doi) GROUP BY 1 ORDER BY 1""").fetchall()
(OUT / "index.json").write_text(json.dumps({
    "source": "OpenAlex API (works by DOI, open access locations)", "built": time.strftime("%Y-%m-%d"),
    "rule": "records without an institutional PDF, with a DOI; the best open access copy OpenAlex knows",
    "files": ["openalex.parquet"],
    "repositories": [dict(zip(["repository", "without_pdf_with_doi", "open_copy", "open_pdf"], s)) for s in stats],
}, indent=1) + "\n")
for s in stats:
    print(s)
print("openalex.parquet", round((OUT / "openalex.parquet").stat().st_size / 1e6, 1), "MB")
