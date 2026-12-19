**A link inside an HTML comment no longer creates a link in the brain's graph.**

### Fixed
- A commented-out note such as `<!-- ask [[people/alice-example]] later -->` was extracted as a real `mentions` edge on import and by `gbrain extract`, so `backlinks` listed pages that never visibly link. Link extraction now skips HTML comments, as mention and attendance extraction already did. Links next to a comment are still found.
