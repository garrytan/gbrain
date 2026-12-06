**Fix doctor cap and config-read checks, quoted phone lookups in whois, household schema declarations in gbrain-base-v2, sync glob caching, a circular-import crash, and upgrade failure exit codes.**

### Fixed
- Make `gbrain doctor` warn with `skill_router_daily_cap` whenever today's model-picker spend meets or exceeds a positive daily cap even without a recorded refusal fallback (#11112, supersedes #11126).
- Make `gbrain doctor` warn with `unknown` health through `checkError` when `sync_config_keys` config reads reject instead of reporting a clean `ok` (#11114, supersedes #11125).
- Strip surrounding quotes and whitespace before phone detection and canonicalization in `gbrain whois` so quoted phone queries classify as phone lookups and match stored numbers (#11113).
- Declare the writer-owned `household` annotation type in `gbrain-base-v2.yaml` matching `gbrain-base.yaml` so `gbrain household add` emits no `page_type_undeclared` warning and `unify-types` leaves household records intact (#11128).
- Memoize compiled glob regular expressions inside a bounded cache in `matchesAnyGlob` so large `sync.exclude` lists stop recompiling every pattern on every synced path (partially addresses #11092).
- Move `RETRACTION` into the zero-import leaf module `src/core/search/retraction-cues.ts` so loading `src/core/search/saved-facts-match.ts` first no longer crashes with a circular-import TDZ ReferenceError (GST-5272).
- Set a non-zero CLI exit verdict when `gbrain upgrade` prints `Binary: upgrade failed` across failed `bun`, `bun-link`, and unknown install-method paths so failed upgrades never exit 0.
