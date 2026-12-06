**Fix doctor cap and config-read checks, quoted phone lookups in whois, sync glob caching, a circular-import crash, and upgrade failure exit codes.**

### Fixed
- Make `gbrain doctor` warn with `skill_router_daily_cap` whenever today's model-picker spend meets or exceeds a positive daily cap even without a recorded refusal fallback (#11112, supersedes #11126).
- Make `gbrain doctor` warn with `unknown` health through `checkError` when `sync_config_keys` config reads reject instead of reporting a clean `ok` (#11114, supersedes #11125).
- Strip surrounding quotes and whitespace before phone detection and canonicalization in `gbrain whois` so quoted phone queries classify as phone lookups and match stored numbers (#11113).
- Memoize compiled glob regular expressions inside a 4,096-entry bounded cache with pseudo-random slot replacement in `matchesAnyGlob` so large `sync.exclude` lists stop recompiling every pattern on every synced path without cyclic thrashing just above the cap (partially addresses #11092).
- Move `RETRACTION` into the zero-import leaf module `src/core/search/retraction-cues.ts` so loading `src/core/search/saved-facts-match.ts` first no longer crashes with a circular-import TDZ ReferenceError (GST-5272).
- Set a non-zero CLI exit verdict whenever `gbrain upgrade` prints `Binary: upgrade failed` (failed `bun`, `bun-link`, unknown install-method, and unsupported-platform or missing-asset binary paths) so failed upgrades never exit 0.
