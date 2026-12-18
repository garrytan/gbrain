**The dream cycle prices a Chinese, Japanese or Korean prompt at its real size before checking its spend cap.**

### Fixed
- The spend checks of `synthesize`, `drift` and `edge_contradictions` estimated a prompt's input tokens as its length / 4, so a CJK prompt was priced at about a quarter of its tokens and, above a long-prompt threshold, at the short-prompt rate: with `dream.synthesize.budget_usd` 0.03 a 150,000-character Japanese transcript (about $0.078) was estimated at $0.0079 and submitted. They now use `estimateTokens`, which counts a CJK character as a token.
