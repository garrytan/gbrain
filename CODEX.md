# Codex Runbook (Local Dev)

This file is for Codex CLI sessions. At the start of a new session, read
`CODEX.md` and follow the instructions below.

## Shell/Ruby Environment

Codex runs in a non-interactive shell and does NOT source `.zshrc`.
Always initialize rbenv before running any Ruby/Rails command:

```bash
eval "$(rbenv init - zsh)"
rbenv shell 3.4.8
```

## Database Connectivity

Rails defaults to a Unix socket at `/tmp/.s.PGSQL.5432`. In sandboxed runs,
the socket can be blocked. Prefer TCP for tests when needed:

```bash
PGHOST=localhost
```

## Canonical Test Commands

```bash
eval "$(rbenv init - zsh)"
rbenv shell 3.4.8
PGHOST=localhost bin/rails test
```

## Notes

- If tests still fail to connect to Postgres, ensure the local server is
  running and listening on TCP (`localhost:5432`).
- If the environment blocks the socket, request escalated permissions.
