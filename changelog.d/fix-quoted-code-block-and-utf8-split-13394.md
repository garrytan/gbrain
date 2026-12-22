---
important: data-loss
---
**Keep extracted atoms, Life Chronicle events, and JSON replies intact when model output quotes a code block or splits multi-byte characters across stream reads.**

### Fixed

- Ignore triple backticks inside JSON string values when unwrapping model replies in `extract_atoms`, `auto_chronicle`, and `parseLlmJson` so quoted code blocks (including `[]` or `{}`) never drop facts or retire pages as empty (#13394).
- Use stateful UTF-8 decoding in the `claude-cli` provider and `gbrain serve` IPC client reads so multi-byte characters split across chunks arrive whole instead of turning into replacement characters (#13394).
