# Third-party material

Test data and the Explore query templates come from the original, unmodified BSBM tools v0.2 (© 2008 Andreas Schultz, GPL v3 or later), downloaded on demand from
https://downloads.sourceforge.net/project/bsbmtools/bsbmtools/bsbmtools-0.2/bsbmtools-v0.2.zip
into `build/` (git-ignored). The tools are not redistributed in this repository. The generated RDF is output of that program, not part of it, and uses BSBM's namespaces and data model.

`npm run demo:build` copies a generated 100-product database and the instantiated Explore queries (text from the BSBM query templates) into `build/demo/`. This repository is GPL-3.0-or-later, which is compatible with the BSBM licence, so that bundle may be published; keep this notice with it.

npm dependencies (Comunica, N3, DuckDB, DuckDB-Wasm, …) are not vendored; see `package-lock.json`.
