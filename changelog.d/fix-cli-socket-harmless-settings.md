**A running `gbrain serve --cli-socket` keeps answering command-line reads after a settings change that cannot affect them, and refuses after one that can.**

### Fixed
- Changing a `config.json` setting no read uses, such as the skill resolver's, no longer makes a running serve refuse every `gbrain search`, `query`, `get` and `recall` until it restarts. Any other change, including a setting this release does not know, still refuses, and so does an edit made while the serve is starting.
- After `gbrain config set` changed a model or provider URL, a running serve kept sending query text to the old one. It now refuses the call, the CLI answers it with the new settings, and `gbrain doctor` says to restart the serve. The same goes for three vector search settings a serve keeps from its first use.
- A CLI is refused when its provider key, `GOOGLE_GENERATIVE_AI_BASE_URL`, `claude` executable or login (when a model runs through it) or guardrail module differs from the serve's. Keys are compared as SHA-256 and never sent or logged.
- A refused CLI answers with its own provider key instead of the serve's. If the provider rejects that key, such as an outdated one in a cron job, a search returns keyword matches only, still exits 0, and prints `Error [embedding_auth_failed]: The OpenAI embedding provider rejected its key (HTTP 401)` with the variable's name on stderr. Set the current key in that job's environment.
- A CLI is refused when its database URL names another `search_path` or its `PGPORT`, `PGDATABASE`, `PGUSER` or `PGHOST` points a shorter or multi-host URL at another database.
- OpenAI model discovery during a read changes only the default models. A model setting edited at that moment no longer moves the call to another provider, and neither does an MCP call that switches the serve to other models while the read runs.
- `gbrain doctor --only cli_socket_refusals` counts only the running serve's refusals and says whether to restart the serve or align the caller.
