**Production installs are smaller and keep all 30 built-in code grammars.**

### Changed
- Source installs skip seven unused grammar files. Production dependencies no longer include a second grammar bundle, the test copy of `marked`, or the unused `openai` package. The AI and MCP SDKs still install the event stream parsers they use.
