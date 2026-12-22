**Printed commands name the brain they are for.**

### Fixed
- `gbrain trust review`, `gbrain trust explain`, the confirmation an owner action asks for, and the stuck-proposal line of `gbrain doctor` now print their commands with `--brain`, in text and with `--json`.
- `gbrain forget` messages that name a command to run next, `--purge` included, print it with `--brain` too.
- `gbrain forget` says which brain it changed when you have more than one.
- A brain's id now wins over an alias with the same name everywhere `--brain` is read.
