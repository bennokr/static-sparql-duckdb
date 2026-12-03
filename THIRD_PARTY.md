# Third-party material

## BSBM (GPL-3.0-or-later): the demo's data and queries only

Test data and the Explore query templates come from the original, unmodified BSBM tools v0.2 (© 2008 Andreas Schultz, GPL v3 or later), downloaded on demand from
https://downloads.sourceforge.net/project/bsbmtools/bsbmtools/bsbmtools-0.2/bsbmtools-v0.2.zip
into `build/` (git-ignored). Neither the tools nor their output nor their query text is in this repository (the generated data is in `fixtures/`, git-ignored; the templates are read from `build/generator/` at run time). The generated RDF is output of that program and uses BSBM's namespaces and data model.

`npm run demo:build` copies a generated 100-product database and the instantiated Explore queries (text from the BSBM query templates) into `build/demo/`. That bundle is therefore **GPL-3.0-or-later** as far as the data and the query text go: the build writes the licence text (`LICENSE-BSBM.txt`, from `LICENSES/GPL-3.0-or-later.txt`) and `NOTICE.txt` next to them, and the page says so. The engine code in the bundle is this repository's, MIT-licensed, which GPL permits to be combined and distributed with GPL material; the bundle as a whole is distributed under GPL-3.0-or-later terms. Anyone who takes only the library gets MIT code and no BSBM material.

## npm dependencies

Comunica, N3, DuckDB, DuckDB-Wasm, Traqula and the rest are MIT-licensed and are not vendored; see `package-lock.json`. The W3C test suite (`npm run`-fetched into `test/w3c/rdf-tests/`, git-ignored) is under the W3C Software and Document licence.
