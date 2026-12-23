<!-- readme-edit: the benchmark table is split into the newest result and results on earlier models -->
**The README and proof page drop three benchmark results that didn't measure a normal install, and keep the newest result apart from older ones.**

### Documentation
- The planted-false-claims result (7.3% against 23.3%) is withdrawn from the README and the proof page. The test had `write_gate.external_mode` on `quarantine` and `trust.agent_activation` on `suppress`, which is stricter than gbrain's defaults, so it doesn't show what a normal install does. It comes back when it has been measured with the defaults.
- Automatic dedupe is remeasured on `v0.60.883.0` with the same result: all 77 links were right, and it still finds only 77 of 436 planted duplicates by itself.
- The startup-memory result of December 7 is gone. In that test and its December 23 repeat the model couldn't search, and three of the five older notes the list found were stored four or five times, which `remember` doesn't do. The list also missed the other 5 of 10. The proof page explains it.
- The proactive-loading result of December 10 is gone. That test and its December 23 repeat used gbrain's context engine, which `gbrain setup openclaw` doesn't switch on, and searched by keyword only. A result for a normal install follows when it has been measured.
- Results on earlier models have their own table that names the release and models of each row.
- The business SQL row is gone and LoCoMo10 is marked retired, because we no longer run either benchmark.
