# Run `brew bundle` to install everything below.

# Application runtime
brew "elixir"
brew "postgresql@17"

# Brain runtime — every tenant is a Docker container, so dev needs the
# docker daemon. Colima is the open-source VM that runs the daemon on
# macOS (drop-in replacement for Docker Desktop, no license).
brew "colima"
brew "docker"

# Process runner for Procfile.dev (`overmind start -f Procfile.dev`).
brew "overmind"

# Fly.io CLI — used to deploy staging/production and manage secrets.
# Not needed to run the app locally; here so a new contributor has
# everything they'd need for the full lifecycle.
brew "flyctl"

# 1Password CLI — `mix gbrain.bootstrap <env>` uses it to pull the
# credentials master key (config/credentials/dev.key, etc.) from the
# Overton `gbrain` vault, so onboarding doesn't depend on someone
# DM-ing you a secret.
brew "1password-cli"
