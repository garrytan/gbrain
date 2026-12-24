**`gbrain doctor` now checks the per-turn hook in each of your Hermes homes instead of reporting one home's result for all of them.**

### Fixed
- With several Hermes homes, `gbrain doctor` looked only at the current one and repeated that result for every home. Each home it set up now has its own result with the file it read, and the repair for another home names that home.
- `gbrain doctor` now also lists a gbrain hook in the current Hermes home when this brain has no record of setting it up, for example a home you copied by hand or set up with another `GBRAIN_HOME`. It said nothing about an old or failing hook there before.

### Known limits
- Doctor does not search the disk for Hermes homes. For one it does not list, run it with `HERMES_HOME` set to that home.
