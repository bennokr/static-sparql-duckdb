#!/usr/bin/env python3
"""Compare run_queries.mjs output against an oxigraph oracle over the original N-Triples.
usage: compare.py EXAMPLES_DIR RHEA.nt static_results.json out.json
"""
import glob, json, os, re, sys, collections
from decimal import Decimal
import pyoxigraph as ox

ex, nt, res_file, out = sys.argv[1:5]
store = ox.Store(); store.bulk_load(path=nt, format=ox.RdfFormat.N_TRIPLES)
XSD_STRING = "http://www.w3.org/2001/XMLSchema#string"
NUMERIC = ("integer", "decimal", "double", "float", "int", "long")

def canon(t):
    if t is None: return None
    if isinstance(t, ox.NamedNode): return ["I", t.value]
    if isinstance(t, ox.BlankNode): return ["B", "_"]
    dt = t.datatype.value if t.datatype else ""
    return ["L", t.value, "" if dt == XSD_STRING or t.language else dt, t.language or ""]

def loose(rows):
    def c(t):
        if t and t[0] == "L" and t[2].rsplit("#", 1)[-1] in NUMERIC:
            try: return ["N", str(Decimal(t[1]).normalize())]
            except Exception: return t
        return t
    return sorted(json.dumps([c(t) for t in r]) for r in rows)

queries = {}
for f in glob.glob(os.path.join(ex, "*.ttl")):
    m = re.search(r'sh:select\s+"""(.*?)"""', open(f, encoding="utf8").read(), re.S)
    if m: queries[os.path.basename(f)[:-4]] = m.group(1)

report = []
for rec in json.load(open(res_file)):
    r = {k: rec.get(k) for k in ("query", "status", "ms", "sqlStatements", "fallbacks")}
    r["rows"] = len(rec["rows"]) if rec.get("rows") is not None else None
    if rec["status"] == "ok":
        try:
            o = store.query(queries[rec["query"]])
            vars_ = [v.value for v in o.variables]
            orows = [[canon(row[v]) for v in vars_] for row in o]
        except Exception as e:
            r["status"] = "oracle-error"; report.append(r); continue
        if rec["rows"] == [] and not orows:
            r["verdict"] = "match-empty"
        else:
            # static engine reports only variables that are bound somewhere; align by name
            sv = rec["vars"]
            idx = [vars_.index(v) for v in sv if v in vars_]
            if len(idx) != len(sv):
                r["verdict"] = "vars-differ"
            else:
                proj = [[row[i] for i in idx] for row in orows]
                a, b = loose(proj), loose(rec["rows"])
                r["verdict"] = "match" if a == b else "MISMATCH"
                r["oracle_rows"] = len(orows)
    else:
        r["verdict"] = rec["status"]; r["info"] = rec.get("info")
    report.append(r)
json.dump(report, open(out, "w"), indent=1)
print(collections.Counter(r["verdict"] if "verdict" in r else r["status"] for r in report))
