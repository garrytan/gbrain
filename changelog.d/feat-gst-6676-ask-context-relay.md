**Add an internal offline context-relay adapter package and contract suite for bounded worker lookups over direct-message relays.**

### Added
- Added a private zero-dependency Node 24 ESM package under `packages/ask-context-relay/` that bridges a host broker's `lookup(req, { signal })` callback and a stateless coordinator responder over injected direct-message relay callbacks.
- Added a shared synthetic JSON contract fixture under `test/fixtures/ask-context-relay-contract.json` and an offline verification suite in `test/ask-context-relay.test.ts` covering isolated Node 24 packaging, abort and expiry bounds, linked-turn resume, wire-size caps, history overflow recovery, multi-worker isolation, and deterministic index retrieval.
