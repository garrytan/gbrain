**Added opt-in `search.status_priors` to demote pages by `frontmatter.status` in hybrid search.**

### Added
- Opt-in `search.status_priors` config key (empty by default, e.g. `retired:0.5,retracted:0.3`) to demote matching `frontmatter.status` pages inside `applyRankPriors` when an unpenalized competitor exists. Exact slug lookups, history/prior-version queries, and queries naming the status lift the demotion, `supersede_penalty` combines via `Math.min` without double-penalizing, and `knobsHash` isolates cached results when configured.
