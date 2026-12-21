---
important: regression
---
**Restore compatibility for trailing `--json` after `-- <arg>` across CLI operations and update `write-request --help` and `cold-start` docs to place `--json` before `--`.**

### Fixed
- Accepted trailing `--json` (`--json`, `--json=true`, `--json=false`, and `--json true|false`) in `parseOpArgs` and `gbrain recall` only after all declared positional slots following `--` are filled, restoring receipt polling with `gbrain write-request [--brain <name>] -- <request_id> --json` and `gbrain whois -- "<email>" --json` while keeping literal values like `gbrain search -- --json` and rejecting genuine extra positional arguments with `invalid_params`.
- Extended `jsonRequested` and shared-op error writers to recognize trailing `--json` after filled post-`--` positional slots so errors such as `not_found` and `invalid_params` emit valid Agent Operator v1 JSON envelopes on stdout while open positional slots, zero-positional commands, and variadic commands keep `--json` literal.
- Updated `gbrain write-request --help` and `skills/cold-start/hardening.md` so canonical usage places `[--json]` before `--`.
