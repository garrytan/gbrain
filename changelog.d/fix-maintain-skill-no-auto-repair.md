**The `maintain` skill no longer tells agents to run the repairs from `gbrain doctor`.**

### Changed
- When you ask an agent to fix your brain's health, the skill now has it show you the read-only plan (`gbrain doctor --remediation-plan --json`) and run no repair from it. Some of these repairs can change who a note counts as written by, and there's no bulk way back yet. The repair and troubleshooting guides and the v0.60.11.0 upgrade steps say the same. A fix follows, and then the advice comes back.
