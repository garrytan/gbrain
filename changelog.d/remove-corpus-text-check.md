**Contributors can write made-up amounts, years and names in the calibration and BrainBench test texts.**

### Removed
- The check `check:synthetic-corpus-privacy`. It stopped a change when an invented test text named a dollar amount or a year outside 2024–2026, or left out a fixed placeholder name. `check:privacy` and gitleaks still read these files.
