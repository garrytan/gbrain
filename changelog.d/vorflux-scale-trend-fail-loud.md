**The nightly scale run now fails loudly when it cannot choose its sizes, instead of quietly dropping back to the small sizes.**

### Fixed
- The scale tier's nightly plan no longer falls back to the 10k and 20k sizes when the planner (`scripts/scale/trend.ts`) cannot read the nightly history from GitHub, prints nothing, or prints a plan without a usable list of sizes. Before, a nightly that had been promoted to 50k could silently go back to 10k and 20k for five nights while every run showed green. The planner now exits non-zero when `gh` cannot list the nightly runs or `--dir` is unreadable, and the plan job checks that the sizes are a non-empty list of positive whole numbers.
- The planner no longer reports "ceilings stable" and recommends turning on ceiling enforcement when no ceiling or budget was actually checked, for example at 50k, which has no interactive ceilings, with reports that carry no budgets. No threshold, ceiling or size changed.
