<!-- readme-edit: the benchmark table is split into results on the newest models and results on earlier ones -->
**The README and proof page show three benchmarks on the newest models, apart from the older ones.**

### Documentation
- The planted-false-claims result (7.3% against 23.3%) is withdrawn from the README and the proof page. The test had `write_gate.external_mode` on `quarantine` and `trust.agent_activation` on `suppress`, which is stricter than gbrain's defaults, so it doesn't show what a normal install does. It comes back when it has been measured with the defaults.
- Automatic dedupe is remeasured on `v0.60.883.0` with the same result: all 77 links were right, and it still finds only 77 of 436 planted duplicates by itself.
- Startup memory on `v0.60.884.0`: answers follow a note older than a day in 60 of 120 cases with the 90-day list and in 0 of 120 with a 24-hour list. The list still misses 5 of 10 such notes.
- Proactive loading on OpenClaw on `v0.60.884.0`: a session of three questions costs $0.163 with it and $0.423 without it. Answers aren't measurably better. Without the OpenClaw permission it needs, gbrain falls back to an older mode that cost more than no pointers in its last test.
- Results on earlier models have their own table that names the release and models of each row.
- The business SQL row is gone and LoCoMo10 is marked retired, because we no longer run either benchmark.
