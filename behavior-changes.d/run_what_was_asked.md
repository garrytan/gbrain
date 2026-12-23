---
kind: default
---
`gbrain reindex-search-vector` and `gbrain doctor --probe` now run when called, without `--yes` and without exit 3 in scripts. The first rebuilds only the keyword index (page text is untouched), the second sends one test request costing a fraction of a cent. `--yes` is still accepted. Plain `gbrain doctor` still calls no provider, and a provider declined in `gbrain setup` is still never called.
