**A link inside an HTML comment no longer creates a link in the brain's graph.**

### Fixed
- A commented-out note such as `<!-- ask [[people/alice-example]] later -->` was extracted as a real `mentions` edge on import and by `gbrain extract`, so `backlinks` listed pages that never visibly link. Link extraction now skips HTML comments, as mention and attendance extraction already did. Links next to a comment are still found. Link extraction reads comments as CommonMark 0.31 does: a `<!--` shown as text (escaped, or left open in a line of text) hides nothing, and the empty comments `<!-->` and `<!--->` end where they start. The other passes that skip comments keep their stricter rule.
