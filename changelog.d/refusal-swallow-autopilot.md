**The autopilot's no-worker probe and atom auto-drain no longer turn a Rust brain's "this engine cannot do that" into a quiet default.**

### Fixed
- The no-worker probe and the atom auto-drain submit caught every error and carried on, so on a Rust brain the warning never fired and no source was drained, with nothing saying why. Each now lets the engine's `engine_capability_missing` refusal through; any other error is handled as before. The source cooldown and the self-upgrade idle check are unchanged.
