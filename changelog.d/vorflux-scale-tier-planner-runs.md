**The nightly scale tier picks its brain sizes again, and a planner crash now turns the run red.**

### Fixed
- The scale tier's nightly planner (`scripts/scale/trend.ts`) crashed on every scheduled run since 2026-10-13: the plan job checks out only `scripts/scale`, and the planner had started to import engine code outside it. The workflow hid the crash and fell back to the 10k and 20k sizes, so the 50k tier never ran and the ceiling trend was never assessed, while every nightly showed green. The interactive ceilings now live in an import-free `scripts/scale/ceilings.ts`, and the workflow no longer swallows a planner crash. The first nightly runs after this change may go red; that red is real, not a regression.
