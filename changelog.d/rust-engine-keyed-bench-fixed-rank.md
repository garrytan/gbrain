**The Rust engine's keyed-lookups benchmark now reports query and import times measured with the corrected percentile.**

### Documentation
- The keyed-lookups benchmark results were measured again, three runs per arm at 300 and 10,000 pages, with the percentile that takes the true nearest sample. The earlier rows took one sample too high. At 10,000 pages a bench query now takes 324.4 ms at the median on the build before the keyed lookups and 185.6 ms on the build that added them, and 348.9 ms and 218.5 ms at the 95th percentile. The second build also carries 306 other trunk commits, so not all of the gain comes from the keyed lookups; `rust/bench/keyed-lookups/RESULTS.md` names both builds. No code changes; nothing to do on upgrade.
