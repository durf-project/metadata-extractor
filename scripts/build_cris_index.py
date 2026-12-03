"""Build the CRIS lookup index the front-end queries in the browser.

Reads cris.publications from the ORI DuckLake (OAI-PMH harvest of Dutch CRIS systems) and
writes compact Parquet files with only what reconciliation needs, to data/cris/:

  part-N.parquet  the records, sorted by a normalised title key (exact and prefix title lookups
                  read only a few row groups; DOI and Handle lookups read only those columns)
  index.json      snapshot, record count, the parts, and per repository its institution, ROR,
                  OAI identifier prefix and landing-page URL template

    uv run scripts/build_cris_index.py        (needs network access to objectstore.surf.nl)
"""
# /// script
# requires-python = ">=3.10"
# dependencies = ["duckdb>=1.4"]
# ///
import duckdb, pathlib, time

LAKE = "https://objectstore.surf.nl/cea01a7216d64348b7e51e5f3fc1901d:sprouts/catalog.ducklake"
OUT = pathlib.Path(__file__).resolve().parent.parent / "data"

con = duckdb.connect()
for ext in ("ducklake", "httpfs"):
    con.execute(f"INSTALL {ext}; LOAD {ext};")
con.execute(f"ATTACH 'ducklake:{LAKE}' AS lake (READ_ONLY)")
snapshot = con.execute("SELECT max(snapshot_id) FROM ducklake_snapshots('lake')").fetchone()[0]

t = time.time()
con.execute(r"""
CREATE TABLE idx AS
WITH src AS (
  SELECT
    repository,
    repository_info.institution AS institution,
    repository_info.ror         AS ror,
    header.identifier           AS oai_id,
    "cerif:URL"                 AS url,
    nullif(lower(regexp_replace(trim("cerif:DOI"), '^(https?://(dx\.)?doi\.org/|doi:)', '', 'i')), '') AS doi,
    nullif(lower(regexp_replace(trim("cerif:Handle"), '^(https?://hdl\.handle\.net/|hdl:)', '', 'i')), '') AS handle,
    "cerif:Title"[1]."#text"    AS title,
    try_cast(left("cerif:PublicationDate", 4) AS INTEGER) AS year,
    "pubt:Type"."#text"         AS type,
    "ar:Access"                 AS access,
    list_transform("cerif:Authors"."cerif:Author", lambda a: a."cerif:Person"."cerif:PersonName"."cerif:FamilyNames") AS surnames,
    coalesce(len("cerif:FileLocations"."cerif:Medium"), 0) AS files
  FROM lake.cris.publications
)
SELECT *,
  -- title key: lower case letters and digits only, used for exact and prefix matches
  nullif(regexp_replace(lower(strip_accents(coalesce(title, ''))), '[^a-z0-9]+', '', 'g'), '') AS tkey,
  array_to_string(list_slice(surnames, 1, 3), '; ') AS first_authors
FROM src
""")
print("rows", con.execute("SELECT count(*), count(doi), count(handle), count(tkey) FROM idx").fetchone(), round(time.time() - t), "s")

# Per repository: institution, ROR, OAI identifier prefix and landing-page URL template, so each
# record only needs its local id (the part after the last "/" of its OAI identifier).
con.execute(r"""
CREATE TABLE rec AS SELECT *,
  regexp_extract(oai_id, '^(.*/)([^/]+)$', 1) AS oai_prefix,
  regexp_extract(oai_id, '^(.*/)([^/]+)$', 2) AS rid
FROM idx""")
repos = con.execute(r"""
WITH u AS (
  SELECT repository, any_value(institution) institution, any_value(ror) ror, mode(oai_prefix) oai_prefix,
         mode(CASE WHEN url LIKE '%' || rid THEN left(url, length(url) - length(rid)) END) url_prefix
  FROM rec GROUP BY repository)
SELECT * FROM u ORDER BY repository""").fetchall()
con.execute("CREATE TABLE repos(repository VARCHAR, institution VARCHAR, ror VARCHAR, oai_prefix VARCHAR, url_prefix VARCHAR)")
con.executemany("INSERT INTO repos VALUES (?,?,?,?,?)", repos)

OUT_CRIS = OUT / "cris"
OUT_CRIS.mkdir(parents=True, exist_ok=True)
for old in OUT_CRIS.glob("*.parquet"):
    old.unlink()
# Records sorted by title key and split in parts below GitHub's 100 MB file limit. A DOI or Handle
# lookup reads only those columns; a title lookup reads only the row groups whose key range fits.
con.execute(f"""
COPY (
  SELECT left(r.tkey, 48) AS tkey, r.repository, r.rid,
         CASE WHEN r.oai_id = p.oai_prefix || r.rid THEN NULL ELSE r.oai_id END AS oai_id,
         CASE WHEN r.url = p.url_prefix || r.rid THEN NULL ELSE r.url END AS url,
         r.doi, r.handle, r.title, r.year, r.type, r.access, r.first_authors, len(r.surnames) AS authors, r.files,
         (row_number() OVER (ORDER BY r.tkey NULLS LAST, r.repository, r.rid) - 1) // 800000 AS part
  FROM rec r JOIN repos p USING (repository)
  ORDER BY r.tkey NULLS LAST, r.repository, r.rid
) TO '{OUT_CRIS}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000, PARTITION_BY (part), OVERWRITE_OR_IGNORE)""")
# flatten part=N/data_0.parquet to part-N.parquet
for d in sorted(OUT_CRIS.glob("part=*")):
    for f in d.glob("*.parquet"):
        f.rename(OUT_CRIS / f"part-{d.name.split('=')[1]}.parquet")
    d.rmdir()
import json
parts = sorted(f.name for f in OUT_CRIS.glob("part-*.parquet"))
(OUT_CRIS / "index.json").write_text(json.dumps({
    "source": LAKE, "table": "cris.publications", "snapshot": snapshot, "built": time.strftime("%Y-%m-%d"),
    "records": con.execute("SELECT count(*) FROM rec").fetchone()[0], "parts": parts,
    "repositories": [dict(zip(["repository", "institution", "ror", "oai_prefix", "url_prefix"], r)) for r in repos],
}, indent=1) + "\n")
for f in sorted(OUT_CRIS.iterdir()):
    print(f.name, round(f.stat().st_size / 1e6, 1), "MB")
