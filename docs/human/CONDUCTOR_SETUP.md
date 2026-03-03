Conductor Workspace Setup

Each Conductor workspace lives under `/conductor/workspaces/garryslist/` (e.g. `tehran`, `seoul`, etc.).

**Credentials:** Create a shared credentials directory so all workspaces can find your keys:

```
mkdir -p /conductor/workspaces/garryslist/config/credentials
```

Place your `development.key` and `production.key` there. The setup script walks up the directory tree, so every workspace will automatically pick them up.

**Then** run `bin/setup-workspace` inside any new workspace and you're good to go.
