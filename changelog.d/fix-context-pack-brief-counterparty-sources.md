**`context_pack` resolves the counterparty of its pull brief across the sources the pack reads.**

### Fixed
- The brief resolved its counterparty in the home source only, while the pack's entities resolve across every readable source: a person in a federated source got a card and `counterparty_unresolved` in the same call. The counterparty now resolves like the pack's entities.
