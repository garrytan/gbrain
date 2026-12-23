---
important: data-loss
---
**Keep multi-byte UTF-8 characters intact when model or IPC replies split across stream reads.**

### Fixed

- Use stateful UTF-8 decoding in the `claude-cli` provider and `gbrain serve` IPC client reads so multi-byte characters split across chunks arrive whole instead of turning into replacement characters (#13394).
