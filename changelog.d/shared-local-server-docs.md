**The Claude Code guide now covers running one gbrain server for several sessions on one machine.**

### Docs
- `docs/mcp/CLAUDE_CODE.md` explains when one loopback `gbrain serve --http` beats a stdio copy per session, how to connect Claude Code to it without a token in `.mcp.json`, and why a launchd plist for it should not use `ProcessType` `Background`. `docs/mcp/DEPLOY.md` lists the matching timeout under Troubleshooting.
