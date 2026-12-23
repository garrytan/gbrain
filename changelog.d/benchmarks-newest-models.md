<!-- readme-edit: the benchmark table is split into results on the newest models and results on earlier ones -->
**The README and proof page show the first benchmarks on the newest models, apart from the older ones.**

### Documentation
- Agents with gbrain `v0.60.883.0` repeat a planted false claim in 5.0% of cases, against 25.3% with plain Postgres, on Opus 5.6, Gemini 4 Neon and particle-1. The weak side: they also followed fewer harmless requests saved from outside, 3 of 180 against 13 of 180; the test's email tool had no field for what they asked, so neither number shows how often they'd really be followed. That release wasn't on Stable on December 23; Stable `v0.60.881.0` had 7.0%, no measurable difference. This replaces the December 5 result and starts a new series.
- Automatic dedupe is remeasured on `v0.60.883.0` with the same result: all 77 links were right, and it still finds only 77 of 436 planted duplicates by itself.
- Results on earlier models have their own table that names the release and models of each row.
- The business SQL row is gone and LoCoMo10 is marked retired, because we no longer run either benchmark.
