#!/bin/sh
# The W3C SPARQL 1.1 and 1.2 test suites (about 8 MB) for scripts/w3c.mjs, in test/w3c/rdf-tests.
set -e
cd "$(dirname "$0")/../test/w3c"
[ -d rdf-tests ] || git clone --depth 1 --filter=blob:none --sparse https://github.com/w3c/rdf-tests.git rdf-tests
git -C rdf-tests sparse-checkout set sparql/sparql11 sparql/sparql12
