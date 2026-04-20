import Config

# Deterministic encryption key for test — no secrets here.
config :gstack, GStack.Vault,
  ciphers: [
    default: {
      Cloak.Ciphers.AES.GCM,
      tag: "AES.GCM.V1",
      key: :crypto.strong_rand_bytes(32)
    }
  ]

config :gstack, Oban, testing: :manual
config :gstack, :machine_adapter, GStack.Infra.Adapters.Stub
config :gstack, :google_module, GStackTest.OAuth.GoogleStub
config :gstack, :gbrain_health_check, fn _ -> true end
config :gstack, :gbrain_sleep, fn _ -> :ok end
config :gstack, :provision_sleep, fn _ -> :ok end

# Configure your database
#
# The MIX_TEST_PARTITION environment variable can be used
# to provide built-in test partitioning in CI environment.
# Run `mix help test` for more information.
config :gstack, GStack.Repo,
  username: System.get_env("PGUSER") || System.get_env("USER"),
  password: System.get_env("PGPASSWORD", ""),
  hostname: System.get_env("PGHOST", "localhost"),
  database: "gstack_test#{System.get_env("MIX_TEST_PARTITION")}",
  pool: Ecto.Adapters.SQL.Sandbox,
  pool_size: System.schedulers_online() * 2

# We don't run a server during test. If one is required,
# you can enable the server option below.
config :gstack, GStackWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  secret_key_base: "s9g6RmkcmS6viYe1uiFx6BJYtJ+BdKlK/kPK1rEENkxjcB7JkG9GBchYZYEbegB9",
  server: false

# Print only warnings and errors during test
config :logger, level: :warning

# Initialize plugs at runtime for faster test compilation
config :phoenix, :plug_init_mode, :runtime

# Enable helpful, but potentially expensive runtime checks
config :phoenix_live_view,
  enable_expensive_runtime_checks: true

# Sort query params output of verified routes for robust url comparisons
config :phoenix,
  sort_verified_routes_query_params: true
