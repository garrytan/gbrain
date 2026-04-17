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

# Stripe billing
config :gstack, :stripe,
  secret_key: System.get_env("STRIPE_SECRET_KEY", ""),
  publishable_key: System.get_env("STRIPE_PUBLISHABLE_KEY", "")

# OAuth providers
config :gstack, :oauth,
  google: [
    client_id: System.get_env("GOOGLE_CLIENT_ID", ""),
    client_secret: System.get_env("GOOGLE_CLIENT_SECRET", ""),
    scopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/calendar.readonly"
    ]
  ]

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
