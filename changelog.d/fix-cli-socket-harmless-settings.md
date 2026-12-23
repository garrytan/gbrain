**A running `gbrain serve --cli-socket` keeps answering command-line reads after a settings change that cannot affect them, and never answers with a model you have replaced.**

### Fixed
- Changing a `config.json` setting no read uses, such as the skill resolver's, no longer makes a running serve refuse every `gbrain search`, `query`, `get` and `recall` until it restarts. Any other change, including a setting this release does not know, still refuses, and so does an edit made while the serve is starting.
- After `gbrain config set` changed a model, provider key or provider URL, a running serve kept sending query text to the old one. It now refuses the call, the CLI answers it with the new settings, and `gbrain doctor` says to restart the serve.
- A CLI with a different `GOOGLE_GENERATIVE_AI_BASE_URL` than the serve is refused, as with the OpenAI and Anthropic URLs.
- `gbrain doctor --only cli_socket_refusals` counts only the running serve's refusals and says whether to restart the serve or align the caller.
