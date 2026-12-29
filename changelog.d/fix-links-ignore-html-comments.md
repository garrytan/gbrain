**A link inside an HTML comment no longer creates a link in the brain's graph.**

### Fixed
- A commented-out note such as `<!-- ask [[people/alice-example]] later -->` was extracted as a real `mentions` edge on import and by `gbrain extract`, so `backlinks` listed pages that never visibly link. Link extraction now skips HTML comments, as mention and attendance extraction already did. Links next to a comment are still found. Comments are read as CommonMark reads them: a `<!--` that renders as visible text (escaped, `<!-->`, or left open in the middle of a line) hides nothing, here and in the mention, attendance and line-grammar passes.
