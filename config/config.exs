# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

# Time zone database — required for DateTime.from_naive/2 with named
# zones (e.g. "America/Los_Angeles"). Source adapters localize
# portal-native timestamps using this; without it Elixir silently
# shifts everything to UTC.
config :elixir, :time_zone_database, Tzdata.TimeZoneDatabase

config :gbrain,
  namespace: GBrain,
  ecto_repos: [GBrain.Repo],
  generators: [timestamp_type: :utc_datetime]

config :gbrain, Oban,
  engine: Oban.Engines.Basic,
  queues: [default: 10, provisioning: 2, health: 5, billing: 5],
  repo: GBrain.Repo

config :gbrain, :machine_adapter, GBrain.Infra.Adapters.Docker

# Runtime substrate detection used to live here as a regex list against
# `machine.image_ref`. That guess-from-tag approach silently misrouted
# every brain whose digest didn't match the pattern (the Fly registry
# never matched the dev-only `:dev` regex). The brain itself knows
# what substrate it's on — `Machines.runtime_layout/1` reads the
# image-baked `/etc/gbrain-runtime-layout` file via a one-time exec
# and caches the answer on the `machines.runtime_layout` column.
# No config knob needed.

# Allow-list of email addresses with access to the /admin section.
# Anyone signed in as any other email gets a 404 for the whole
# namespace — the section's existence isn't even discoverable.
# Override via the GBRAIN_ADMIN_EMAILS env var (comma-separated) at
# runtime; see config/runtime.exs.
config :gbrain, :admin_emails, ["brad@overton.xyz", "jamison@overton.xyz"]

config :gbrain, :openclaw,
  timeout_seconds: 120,
  slow_hint_ms: 5_000,
  retry_backoff_ms: 1_000

# Public-facing base URL the mothership is reachable at — used by
# things in the GBrain.* namespace that need to construct a link
# (e.g., the post-provision welcome email) without referencing
# `GBrainWeb.Endpoint` directly (boundary forbids it).
# Per-target value lives in `config/runtime.exs`; this is the dev
# default.
config :gbrain, :public_base_url, "http://localhost:4300"

# Configure the endpoint
config :gbrain, GBrainWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  render_errors: [
    formats: [html: GBrainWeb.ErrorHTML, json: GBrainWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: GBrain.PubSub,
  live_view: [signing_salt: "qM3h+Rta"]

# Configure esbuild (the version is required)
config :esbuild,
  version: "0.25.4",
  gbrain: [
    args:
      ~w(js/app.js --bundle --target=es2022 --outdir=../priv/static/assets/js --external:/fonts/* --external:/images/* --alias:@=.),
    cd: Path.expand("../assets", __DIR__),
    env: %{"NODE_PATH" => [Path.expand("../deps", __DIR__), Mix.Project.build_path()]}
  ]

# Configure tailwind (the version is required)
config :tailwind,
  version: "4.1.12",
  gbrain: [
    args: ~w(
      --input=assets/css/app.css
      --output=priv/static/assets/css/app.css
    ),
    cd: Path.expand("..", __DIR__)
  ]

# Configure Elixir's Logger
config :logger, :default_formatter,
  format: "$time $metadata[$level] $message\n",
  metadata: [:request_id]

# Use Jason for JSON parsing in Phoenix
config :phoenix, :json_library, Jason

# OAuth scopes (compile-time constant — credentials come from runtime.exs).
#
# Sign-in only requests identity scopes (openid/email/profile). Anything
# more — Gmail, Calendar, Drive — is requested *incrementally* via a
# separate consent screen when a user picks an ability that needs it.
# Asking for read-my-inbox at sign-up was a Personal-Brain-era pattern
# that scared off team prospects who don't need it.
config :gbrain, :oauth,
  google: [
    scopes: [
      "openid",
      "email",
      "profile"
    ]
  ]

# Fleet manager blast-radius caps. Override per-target in
# `config/<env>.exs` or via the encrypted credentials. Defaults err
# on the side of "let the loop work" — too-strict caps stall recovery.
config :gbrain, GBrain.Fleet,
  max_concurrent_provisioning: 20,
  max_concurrent_upgrading: 10,
  max_recovery_attempts_per_machine_per_hour: 6,
  max_recovery_attempts_per_org_per_hour: 30

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
