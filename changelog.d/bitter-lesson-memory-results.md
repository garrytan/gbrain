### Added
- Publish the counted bitter-lesson memory results on gbrain `v0.60.799.0` (`d54f60558`) across `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol` and `gemini-4-neon` ([report](docs/benchmarks/2026-12-02-bitter-lesson-memory.md)): raw-log keyword search is a strong default, a compact entity-and-claim index on top wins on renamed entities (+12.0 points, Holm `p < 0.001`) and changed facts (75.5% against 53.6% for hybrid search alone), vector search adds nothing on paraphrases, and gbrain with fact extraction on trails plain hybrid search by 6.2 points.
- Add the preregistered C4 `L1-self` cells on `blm-w07..12`, with an OpenAI Responses extractor so OpenAI readers can write their own index.

### Fixed
- Record a provider content-filter stop (Gemini `PROHIBITED_CONTENT`) as a counted `safety_stop` instead of a transient `reader_error`, on new rows and on saved rows read at resume.
