**The first piece of GBrain Connect: one saved service, used by two agents that never see its key.**

### Added
- `src/service-connect/`, a small MCP server that each agent starts for itself. It checks the owner's rule for that user, brain, account and agent, takes the saved key from the credential vault, and passes read-only calls to the approved service. It needs no brain and no database. No `gbrain` command starts it yet.
- `scripts/bench/service-connect-baseline.ts` compares a direct connection, Docker's MCP Gateway and GBrain Connect with a made-up service.
