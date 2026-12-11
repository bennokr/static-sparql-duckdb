#!/bin/sh
# Pin the upstream corpus so conformance results are reproducible.
set -eu
revision=5a757a566e106f930935714f77ed818a96070d16
suite="$(dirname "$0")/../test/w3c/rdf-tests"
mkdir -p "$suite"
if [ ! -d "$suite/.git" ]; then
  git -C "$suite" init -q
  git -C "$suite" remote add origin https://github.com/w3c/rdf-tests.git
fi
git -C "$suite" sparse-checkout set sparql/sparql11 sparql/sparql12
if ! git -C "$suite" cat-file -e "$revision^{commit}" 2>/dev/null; then
  git -C "$suite" fetch --depth 1 origin "$revision"
fi
git -C "$suite" checkout -q --detach "$revision"
