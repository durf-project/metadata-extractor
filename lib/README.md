# Vendored libraries

Copied from npm so the page loads without a CDN. Update by replacing the files.

| Folder | Package | Files | License |
| --- | --- | --- | --- |
| `pdfjs/` | `pdfjs-dist@4.10.38` | `pdf.min.mjs`, `pdf.worker.min.mjs` | Apache-2.0 (`pdfjs/LICENSE`) |
| `duckdb/` | `@duckdb/duckdb-wasm@1.33.1-dev57.0` (the version the ORI DuckLake overview uses) | `duckdb-eh.wasm`, `duckdb-browser-eh.worker.js`, and `duckdb-browser.bundle.mjs`: `duckdb-browser.mjs` bundled with its dependency `apache-arrow` by esbuild (`export * from '@duckdb/duckdb-wasm'`, `--bundle --format=esm --minify`) | MIT (DuckDB-WASM), Apache-2.0 (Apache Arrow) |

Only the "eh" (WebAssembly exceptions) build of DuckDB is included: every current browser supports it.
