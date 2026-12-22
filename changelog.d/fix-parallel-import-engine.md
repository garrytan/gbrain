---
bump: patch
---

**`gbrain import` and `gbrain sync` on a second Postgres brain write to that brain (#13418).**

### Fixed
- On a computer whose main brain is on Postgres, `gbrain import --workers` and `gbrain sync` on another Postgres brain could write its pages into the main brain. They now open their extra connections to the brain you named with `--brain`, `GBRAIN_BRAIN_ID` or a folder's `.gbrain-mount` file. `gbrain dream` and `gbrain autopilot --inline` use the same code and are fixed too.
- Before it writes anything, each of these connections checks that it reached the same database as the brain, and the command stops if it did not.
- Pages that already went to the wrong brain stay there. See #13418.
