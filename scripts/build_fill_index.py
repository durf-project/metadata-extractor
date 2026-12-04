"""Build the full text capture index: records without an institutional PDF in their own
repository, whose publication has one in another Dutch repository.

This is section 2a of the theme 3 dashboard storyboard v1.1.1 (durf-project/dashboards,
notebooks/03-full-text-capture/STORYBOARD-v1.1.1.md): co-authored publications often have a PDF
in a colleague institution's repository while the own record holds only the metadata. Those
gaps are the easiest to fill.

Rules, as in the theme 3 dashboard:
  - an institutional PDF is a file in data/files (scripts/build_files_index.py);
  - a gap is a record of repository A without an institutional PDF in A;
  - it can be filled when a record of another repository B for the same publication has one;
  - same publication: the same DOI, or, without a DOI match, the same normalised title, year and
    full sorted list of author surnames (basis "title, year and authors": check the identity).

Writes data/fill/part-N.parquet (sorted by target repository) and data/fill/index.json with per
repository: records, records without an institutional PDF, and how many of those can be filled.

    uv run scripts/build_fill_index.py     (run scripts/build_files_index.py first)
"""
# /// script
# requires-python = ">=3.10"
# dependencies = ["duckdb>=1.4"]
# ///
import duckdb, json, pathlib, time

LAKE = "https://objectstore.surf.nl/cea01a7216d64348b7e51e5f3fc1901d:sprouts/catalog.ducklake"
ROOT = pathlib.Path(__file__).resolve().parent.parent
FILES = ROOT / "data" / "files"
OUT = ROOT / "data" / "fill"

con = duckdb.connect()
for ext in ("ducklake", "httpfs"):
    con.execute(f"INSTALL {ext}; LOAD {ext};")
con.execute(f"ATTACH 'ducklake:{LAKE}' AS lake (READ_ONLY)")
snapshot = con.execute("SELECT max(snapshot_id) FROM ducklake_snapshots('lake')").fetchone()[0]
t = time.time()

# the first institutional PDF of each record (from the file index)
con.execute(f"""
CREATE TABLE pdf AS
SELECT repository, rid, count(*) AS pdfs,
  arg_min(url, url) AS url, arg_min(file_access, url) AS file_access, arg_min(licence, url) AS licence,
  bool_or(lower(coalesce(licence, '')) LIKE '%taverne%') AS taverne,
  any_value(title) AS title, any_value(doi) AS doi, any_value(year) AS year, any_value(type) AS type,
  any_value(publisher) AS publisher, any_value(access) AS access
FROM read_parquet('{FILES}/part-*.parquet') GROUP BY repository, rid""")

# every record, with its matching keys
types = {"c_6501": "Journal article", "c_0640": "Journal", "c_3248": "Book part", "c_5794": "Conference paper",
         "c_db06": "Doctoral thesis", "c_2f33": "Book", "c_93fc": "Report", "c_dcae04bc": "Review article",
         "c_efa0": "Review", "c_8042": "Working paper", "c_3e5a": "Contribution to journal", "c_b239": "Editorial",
         "c_545b": "Letter to the editor", "c_bdcc": "Master thesis", "c_c94f": "Conference output"}
policy = json.loads((ROOT / "scripts" / "theme3_policy.json").read_text())
con.execute("CREATE TABLE aliases(name VARCHAR, grp VARCHAR)")
con.executemany("INSERT INTO aliases VALUES (?, ?)", policy["publisher_aliases"])
con.execute("CREATE TABLE types(code VARCHAR, label VARCHAR)")
con.executemany("INSERT INTO types VALUES (?, ?)", list(types.items()))
con.execute(r"""
CREATE TABLE rec AS
WITH r AS (
  SELECT repository,
    regexp_extract(header.identifier, '([^/]+)$', 1) AS rid,
    "cerif:Title"[1]."#text" AS title,
    nullif(lower(regexp_replace(trim("cerif:DOI"), '^(https?://(dx\.)?doi\.org/|doi:)', '', 'i')), '') AS doi,
    try_cast(left("cerif:PublicationDate", 4) AS SMALLINT) AS year,
    regexp_extract("pubt:Type"."#text", '([^/]+)$', 1) AS type_code,
    regexp_extract("ar:Access", '([^/]+)$', 1) AS access_code,
    list_sort(list_filter(list_transform("cerif:Authors"."cerif:Author",
      lambda a: nullif(lower(strip_accents(trim(a."cerif:Person"."cerif:PersonName"."cerif:FamilyNames"))), '')),
      lambda x: x IS NOT NULL)) AS surnames,
    "cerif:URL" AS landing,
    nullif(trim("cerif:Publishers"."cerif:Publisher"[1]."cerif:OrgUnit"."cerif:Name"[1]."#text"), '') AS publisher_raw
  FROM lake.cris.publications
)
SELECT r.*, coalesce(al.grp, r.publisher_raw, 'Not supplied') AS publisher, coalesce(ty.label, CASE WHEN r.type_code <> '' THEN 'COAR ' || r.type_code ELSE 'Type not supplied' END) AS type,
  CASE WHEN regexp_full_match(coalesce(r.doi, ''), '10\.\d{4,9}/\S+') THEN r.doi END AS doi_key,
  CASE WHEN length(regexp_replace(lower(strip_accents(coalesce(r.title, ''))), '[^a-z0-9]+', '', 'g')) >= 20
        AND r.year IS NOT NULL AND len(r.surnames) > 0
       THEN regexp_replace(lower(strip_accents(r.title)), '[^a-z0-9]+', '', 'g') || '|' || r.year || '|' || array_to_string(r.surnames, ';') END AS sig_key
FROM r LEFT JOIN types ty ON ty.code = r.type_code
LEFT JOIN aliases al ON al.name = trim(regexp_replace(lower(strip_accents(coalesce(r.publisher_raw, ''))), '[^a-z0-9]+', ' ', 'g'))""")
con.execute("""CREATE TABLE rec2 AS SELECT r.*, p.rid IS NOT NULL AS has_pdf,
  count(*) OVER (PARTITION BY r.repository, r.doi_key) AS doi_in_repo FROM rec r LEFT JOIN pdf p USING (repository, rid)""")

# gaps that can be filled: same DOI first, otherwise same title, year and authors
con.execute("""
CREATE TABLE fill AS
WITH gap AS (SELECT * FROM rec2 WHERE NOT has_pdf),
src AS (SELECT r.*, p.url AS pdf_url, p.file_access, p.licence, p.taverne, p.access AS src_access, p.pdfs
        FROM rec2 r JOIN pdf p USING (repository, rid)),
by_doi AS (
  SELECT g.repository, g.rid, g.title, g.doi, g.year, g.type, g.landing, 'DOI' AS basis,
         s.repository AS source_repository, s.rid AS source_rid, s.title AS source_title, s.pdf_url, s.file_access, s.licence, s.taverne, s.src_access,
         g.doi_in_repo > 1 AS doi_shared
  FROM gap g JOIN src s ON g.doi_key = s.doi_key AND g.repository <> s.repository WHERE g.doi_key IS NOT NULL),
by_sig AS (
  SELECT g.repository, g.rid, g.title, g.doi, g.year, g.type, g.landing, 'title, year and authors' AS basis,
         s.repository, s.rid, s.title, s.pdf_url, s.file_access, s.licence, s.taverne, s.src_access, false
  FROM gap g JOIN src s ON g.sig_key = s.sig_key AND g.repository <> s.repository
  WHERE g.sig_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM by_doi d WHERE d.repository = g.repository AND d.rid = g.rid))
SELECT * FROM by_doi UNION ALL SELECT * FROM by_sig""")
# publisher from the file index where the source has it, else from the lake
con.execute("""CREATE TABLE fill2 AS SELECT f.*, coalesce(p.publisher, 'Not supplied') AS publisher
  FROM fill f LEFT JOIN pdf p ON p.repository = f.source_repository AND p.rid = f.source_rid""")
print("fillable pairs", con.execute("SELECT count(*), count(DISTINCT repository || rid) FROM fill2").fetchone(), round(time.time() - t), "s")

OUT.mkdir(parents=True, exist_ok=True)
for old in OUT.glob("*.parquet"):
    old.unlink()
con.execute(f"""
COPY (SELECT *, (row_number() OVER (ORDER BY repository, year DESC NULLS LAST, rid) - 1) // 400000 AS part
      FROM fill2 ORDER BY repository, year DESC NULLS LAST, rid)
TO '{OUT}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000, PARTITION_BY (part), OVERWRITE_OR_IGNORE)""")
for d in sorted(OUT.glob("part=*")):
    for f in d.glob("*.parquet"):
        f.rename(OUT / f"part-{d.name.split('=')[1]}.parquet")
    d.rmdir()
stats = con.execute("""
SELECT r.repository, count(*) AS records, count(*) FILTER (WHERE NOT has_pdf) AS without_pdf,
  (SELECT count(DISTINCT rid) FROM fill2 f WHERE f.repository = r.repository) AS fillable,
  (SELECT count(DISTINCT rid) FROM fill2 f WHERE f.repository = r.repository AND f.file_access = 'Open access') AS fillable_open
FROM rec2 r GROUP BY r.repository ORDER BY r.repository""").fetchall()
(OUT / "index.json").write_text(json.dumps({
    "source": LAKE, "table": "cris.publications", "snapshot": snapshot, "built": time.strftime("%Y-%m-%d"),
    "rule": "institutional PDF as in the theme 3 dashboard v1.1; same publication by DOI, else by title, year and all author surnames",
    "parts": sorted(f.name for f in OUT.glob("part-*.parquet")),
    "repositories": [dict(zip(["repository", "records", "without_pdf", "fillable", "fillable_open"], s)) for s in stats],
}, indent=1) + "\n")
for s in stats:
    print(s)

# Records without an institutional PDF that have a DOI: the input for the OpenAlex and OpenAIRE routes
# (scripts/build_oa_index.py looks their DOIs up). Sorted by repository.
GAPS = ROOT / "data" / "cache"   # not committed (see .gitignore): input for build_oa_index.py
GAPS.mkdir(parents=True, exist_ok=True)
con.execute(f"""COPY (SELECT repository, rid, title, doi_key AS doi, year, type, publisher, landing, doi_in_repo > 1 AS doi_shared
  FROM rec2 WHERE NOT has_pdf AND doi_key IS NOT NULL ORDER BY repository, year DESC NULLS LAST, rid)
  TO '{GAPS / "gaps.parquet"}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000)""")
# a slim copy for the page (the OpenAIRE route looks DOIs up live); titles come from OpenAIRE itself
SLIM = ROOT / "data" / "gaps"
SLIM.mkdir(parents=True, exist_ok=True)
con.execute(f"""COPY (SELECT repository, rid, doi, year, type, publisher, doi_shared FROM '{GAPS / "gaps.parquet"}')
  TO '{SLIM / "gaps.parquet"}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000)""")
print("gaps with a DOI", con.execute(f"SELECT count(*), count(DISTINCT doi) FROM '{GAPS / 'gaps.parquet'}'").fetchone(),
      round((GAPS / "gaps.parquet").stat().st_size / 1e6, 1), "MB")
for f in sorted(OUT.iterdir()):
    print(f.name, round(f.stat().st_size / 1e6, 1), "MB")
