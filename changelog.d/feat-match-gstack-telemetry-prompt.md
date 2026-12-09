<!-- readme-edit: promote README Privacy disclosure section matching gstack (GST-5860) -->
**Upgrade the first-run opt-in usage telemetry prompt to a two-step ask recommending `community` while keeping the default `off`, and add a dedicated `## Privacy` disclosure section to `README.md`.**

### Changed
- Upgraded the `telemetry` first-run decision in `gbrain init` and `gbrain setup` to mark `community` as recommended (`recommended: "community"` on `Decision`, Step 1 option `A) Help gbrain get better! (recommended)`, and Step 2 follow-up `A) Sure, anonymous is fine` / `B) No thanks, fully off`) while keeping runtime telemetry strictly `off` (`unanswered`) until a person explicitly answers, including under `--yes`, `--json`, and unattended runs.
- Stopped burying the active telemetry prompt behind `Nothing needs an answer now` and aligned `renderNotice`'s `user_message` cap with `MAX_USER_MESSAGE` (4,000 chars) so full first-run relays never clip mid-option.
- Promoted the README privacy bullet into a dedicated `## Privacy` section above `## Docs`, disclosing opt-in usage telemetry, the default release check, keyless zero-model retrieval, and provider egress when embedding or chat keys are configured, and synced `docs/guides/telemetry.md`, `docs/protocol/AGENT_OPERATOR_v1.md`, `AGENTS.md`, and `INSTALL_FOR_AGENTS.md`.
