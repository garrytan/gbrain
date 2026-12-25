**The timeline part of the brain score says which pages it counted when no schema pack loads.**

### Fixed
- `gbrain health` and `gbrain doctor` called the timeline score "entity and event pages" even when the schema pack couldn't be loaded and every linkable page was counted. They now say "all linkable pages; schema pack unavailable". The score itself doesn't change. `get_health` returns the same information as `timeline_graded_scope`. Reported by @Masashi-Ono0611 (#11660, #11850).

Contributed by @RealAdhi
