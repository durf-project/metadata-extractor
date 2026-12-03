"""Build the repository file index: the institutional PDFs in each Dutch repository.

The page uses it for "From your repository": pick a repository, see which PDFs it holds, narrow
them down with facets (year, publication type, publisher, access) and run a selection.

A file counts as an institutional PDF with the same rule as the theme 3 dashboard (v1.1):
  - format PDF: MIME type application/pdf, or (without a usable MIME type) a URL ending in .pdf;
  - hosted by the institution: the URL's host is the repository host or one of its institutional
    domains (scripts/theme3_policy.json, copied from the dashboard's host policy).
Publisher names are grouped with the dashboard's publisher aliases.

Writes data/files/part-N.parquet (sorted by repository, so a repository's files are a few row
groups) and data/files/index.json.

    uv run scripts/build_files_index.py        (needs network access to objectstore.surf.nl)
"""
# /// script
# requires-python = ">=3.10"
# dependencies = ["duckdb>=1.4"]
# ///
import duckdb, json, pathlib, time

LAKE = "https://objectstore.surf.nl/cea01a7216d64348b7e51e5f3fc1901d:sprouts/catalog.ducklake"
HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE.parent / "data" / "files"
policy = json.loads((HERE / "theme3_policy.json").read_text())

# COAR resource types: the labels of the theme 3 dashboard, plus a few more; others keep their code
TYPES = {
    "c_6501": "Journal article", "c_0640": "Journal", "c_3248": "Book part", "c_5794": "Conference paper",
    "c_db06": "Doctoral thesis", "c_2f33": "Book", "c_93fc": "Report", "c_dcae04bc": "Review article",
    "c_efa0": "Review", "c_8042": "Working paper", "c_3e5a": "Contribution to journal", "c_b239": "Editorial",
    "c_545b": "Letter to the editor", "c_bdcc": "Master thesis", "c_c94f": "Conference output",
}
ACCESS = {"c_abf2": "Open access", "c_f1cf": "Embargoed", "c_16ec": "Restricted", "c_14cb": "Metadata only"}

con = duckdb.connect()
for ext in ("ducklake", "httpfs"):
    con.execute(f"INSTALL {ext}; LOAD {ext};")
con.execute(f"ATTACH 'ducklake:{LAKE}' AS lake (READ_ONLY)")
snapshot = con.execute("SELECT max(snapshot_id) FROM ducklake_snapshots('lake')").fetchone()[0]

con.execute("CREATE TABLE host_rules(repository VARCHAR, domain VARCHAR)")
con.executemany("INSERT INTO host_rules VALUES (?, ?)", [(r, d) for r, ds in policy["institutional_domains"].items() for d in ds])
con.execute("CREATE TABLE aliases(name VARCHAR, grp VARCHAR)")
con.executemany("INSERT INTO aliases VALUES (?, ?)", policy["publisher_aliases"])
con.execute("CREATE TABLE types(code VARCHAR, label VARCHAR)")
con.executemany("INSERT INTO types VALUES (?, ?)", list(TYPES.items()))
con.execute("CREATE TABLE access(code VARCHAR, label VARCHAR)")
con.executemany("INSERT INTO access VALUES (?, ?)", list(ACCESS.items()))

t = time.time()
con.execute(r"""
CREATE TABLE files AS
WITH rec AS (
  SELECT repository,
    regexp_extract(header.identifier, '([^/]+)$', 1) AS rid,
    "cerif:Title"[1]."#text" AS title,
    nullif(lower(regexp_replace(trim("cerif:DOI"), '^(https?://(dx\.)?doi\.org/|doi:)', '', 'i')), '') AS doi,
    try_cast(left("cerif:PublicationDate", 4) AS SMALLINT) AS year,
    regexp_extract("pubt:Type"."#text", '([^/]+)$', 1) AS type_code,
    regexp_extract("ar:Access", '([^/]+)$', 1) AS access_code,
    nullif(trim("cerif:Publishers"."cerif:Publisher"[1]."cerif:OrgUnit"."cerif:Name"[1]."#text"), '') AS publisher_raw,
    "cerif:FileLocations"."cerif:Medium" AS media
  FROM lake.cris.publications
), f AS (
  SELECT rec.* EXCLUDE (media), m."cerif:URI" AS url,
    lower(nullif(trim(split_part(m."cerif:MimeType", ';', 1)), '')) AS mime,
    regexp_extract(m."ar:Access", '([^/]+)$', 1) AS file_access_code,
    lower(regexp_extract(m."cerif:URI", '(?i)^https?://([a-z0-9.-]+)', 1)) AS host,
    lower(regexp_extract(split_part(split_part(m."cerif:URI", '?', 1), '#', 1), '\.([a-zA-Z0-9]{1,12})$', 1)) AS extension,
    m."cerif:Size" AS size,
    nullif(trim(m."cerif:License"[1]."#text"), '') AS licence
  FROM rec, UNNEST(rec.media) AS t(m)
  WHERE m."cerif:URI" IS NOT NULL
)
SELECT f.repository, f.rid, f.title, f.doi, f.year,
  coalesce(ty.label, CASE WHEN f.type_code <> '' THEN 'COAR ' || f.type_code ELSE 'Type not supplied' END) AS type,
  coalesce(ac.label, 'Not supplied') AS access,
  coalesce(fa.label, 'Not supplied') AS file_access,
  coalesce(al.grp, f.publisher_raw, 'Not supplied') AS publisher,
  f.url, try_cast(f.size AS BIGINT) AS size, f.licence
FROM f
LEFT JOIN types ty ON ty.code = f.type_code
LEFT JOIN access ac ON ac.code = f.access_code
LEFT JOIN access fa ON fa.code = f.file_access_code
LEFT JOIN aliases al ON al.name = trim(regexp_replace(lower(strip_accents(coalesce(f.publisher_raw, ''))), '[^a-z0-9]+', ' ', 'g'))
WHERE (f.mime = 'application/pdf' OR ((f.mime IS NULL OR f.mime IN ('application/octet-stream', 'binary/octet-stream')) AND f.extension = 'pdf'))
  AND (f.host = lower(f.repository) OR EXISTS (
        SELECT 1 FROM host_rules h WHERE h.repository = f.repository AND (f.host = h.domain OR ends_with(f.host, '.' || h.domain))))
""")
print("files", con.execute("SELECT count(*), count(DISTINCT repository || rid) FROM files").fetchone(), round(time.time() - t), "s")

OUT.mkdir(parents=True, exist_ok=True)
for old in OUT.glob("*.parquet"):
    old.unlink()
con.execute(f"""
COPY (SELECT *, (row_number() OVER (ORDER BY repository, year DESC NULLS LAST, rid) - 1) // 500000 AS part
      FROM files ORDER BY repository, year DESC NULLS LAST, rid)
TO '{OUT}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000, PARTITION_BY (part), OVERWRITE_OR_IGNORE)""")
for d in sorted(OUT.glob("part=*")):
    for f in d.glob("*.parquet"):
        f.rename(OUT / f"part-{d.name.split('=')[1]}.parquet")
    d.rmdir()
repos = con.execute("""SELECT repository, count(*) AS pdfs, count(DISTINCT rid) AS records
  FROM files GROUP BY 1 ORDER BY 1""").fetchall()
(OUT / "index.json").write_text(json.dumps({
    "source": LAKE, "table": "cris.publications", "snapshot": snapshot, "built": time.strftime("%Y-%m-%d"),
    "rule": "institutional PDF, as in the theme 3 dashboard v1.1",
    "parts": sorted(f.name for f in OUT.glob("part-*.parquet")),
    "repositories": [{"repository": r, "pdfs": n, "records": k} for r, n, k in repos],
}, indent=1) + "\n")
for f in sorted(OUT.iterdir()):
    print(f.name, round(f.stat().st_size / 1e6, 1), "MB")
