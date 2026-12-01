**Raise the skill picker full-catalog cap to 300, merge above-cap shortlists by score, restore the 4 KB skill body cap, and harden skill reference and selector handling.**

### Fixed
- Raised `PICKER_FULL_CATALOG_MAX` from 150 to 300 so larger combined skill catalogs stay on the cacheable full-catalog picker prompt instead of falling back to a dynamic top-40 shortlist.
- Replaced score-blind round-robin shortlist interleaving above 300 skills with score-merged top-K selection across all eligible catalogs (using size-normalized BM25F score descending, or signal-balanced global RRF when skill vectors are active) with caller catalog precedence and deterministic tie-breaking by skill name and id.
- Restored `BODY_CAP_BYTES` from 12 KB back to 4 KB to prevent body-token inflation from diluting BM25F term specificity, while keeping `references/*.md` indexing, 256 triggers, compact 150-token OpenClaw blocks, and v2 tokenization intact.
- Rejected `references/` symlinks whose resolved path sits under a nested `SKILL.md` inside the same skill folder, added `O_NONBLOCK` and `(dev, ino)` verification to `readHeadRegular` for skill and reference reads, prevented corrupt `receipt.json` files from triggering repeated sibling rebuilds in the hook lane, and normalized trailing punctuation and dotted skill IDs with direct-selector priority in `extractSelectorCandidates`.
