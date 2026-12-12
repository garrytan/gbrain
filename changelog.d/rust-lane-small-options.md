**On the Rust engine, the version reads and the take reads accept more of the read options a remote caller sends.**

### Fixed
- On the Rust engine, the take reads behind the MCP `takes_list`, `takes_search`, `takes_scorecard` and `takes_calibration` tools apply the private-page policy they support, and the version read behind `get_versions` accepts the read options it does not use, instead of stopping on them. Recall with a trust policy, the Chronicle, tag, raw-data and wanted-page reads, and `gbrain whoknows` topic reads still refuse on the Rust engine.
