# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

config :gstack,
  namespace: GStack,
  ecto_repos: [GStack.Repo],
  generators: [timestamp_type: :utc_datetime]

config :gstack, Oban,
  engine: Oban.Engines.Basic,
  queues: [default: 10, provisioning: 2, health: 5],
  repo: GStack.Repo

config :gstack, :machine_adapter, GStack.Infra.Adapters.Docker

config :gstack, :openclaw,
  timeout_seconds: 120,
  slow_hint_ms: 5_000,
  retry_backoff_ms: 1_000

# Configure the endpoint
config :gstack, GStackWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  render_errors: [
    formats: [html: GStackWeb.ErrorHTML, json: GStackWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: GStack.PubSub,
  live_view: [signing_salt: "qM3h+Rta"]

# Configure esbuild (the version is required)
config :esbuild,
  version: "0.25.4",
  gstack: [
    args:
      ~w(js/app.js --bundle --target=es2022 --outdir=../priv/static/assets/js --external:/fonts/* --external:/images/* --alias:@=.),
    cd: Path.expand("../assets", __DIR__),
    env: %{"NODE_PATH" => [Path.expand("../deps", __DIR__), Mix.Project.build_path()]}
  ]

# Configure tailwind (the version is required)
config :tailwind,
  version: "4.1.12",
  gstack: [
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
config :gstack, :oauth,
  google: [
    scopes: [
      "openid",
      "email",
      "profile"
    ]
  ]

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
