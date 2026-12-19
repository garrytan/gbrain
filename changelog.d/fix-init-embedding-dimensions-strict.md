**`gbrain init --embedding-dimensions` now refuses a value that is not a positive whole number instead of building a brain of the wrong vector width.**

### Fixed
- `--embedding-dimensions 7G8` was read as 7, so init saved a 7-dimension brain and exited 0; `abc` was ignored and the provider default used without a word. init now exits 2 before writing anything, with `gbrain init: --embedding-dimensions needs a positive whole number, got '<value>'` (`invalid_params` with `--json`).
