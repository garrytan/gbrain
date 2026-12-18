**`gbrain call` answers parameters that are not one JSON object with `invalid_params` and exit 2, as its exit-code table promises.**

### Fixed
- `gbrain call <tool> '<params>'` with text that does not parse as JSON, or with an array, string, number or `null`, failed with `internal_error`, exit 1, nothing on stdout and a fix pointing at `gbrain doctor`. The parameters are now checked before the call: any of these is refused as `invalid_params`, exit 2, with the error envelope on stdout, and nothing reaches the engine.
