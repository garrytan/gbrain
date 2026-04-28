import Config

# Deterministic encryption key for test — no secrets here.
config :gbrain, GBrain.Vault,
  ciphers: [
    default: {
      Cloak.Ciphers.AES.GCM,
      tag: "AES.GCM.V1", key: :crypto.strong_rand_bytes(32)
    }
  ]

config :gbrain, Oban, testing: :manual
config :gbrain, :machine_adapter, GBrain.Infra.Adapters.Stub
config :gbrain, :google_module, GBrainTest.OAuth.GoogleStub
config :gbrain, :gbrain_health_check, fn _ -> true end
config :gbrain, :gbrain_sleep, fn _ -> :ok end
config :gbrain, :provision_sleep, fn _ -> :ok end
# The Stub machine adapter doesn't run a real openclaw gateway —
# substitute a no-op pairing so provision/recreate tests don't hang
# waiting for a WS connection that's never coming.
config :gbrain, :openclaw_pairing_module, GBrain.OpenClaw.Pairing.Stub

# Same reason: the SessionSubscriber would otherwise try to open a
# real subscribe WS against the Stub adapter's non-existent gateway.
# The stub returns an idle pid so the subscriber's lifecycle wiring
# runs end-to-end (start, monitor, terminate) without network.
config :gbrain, :openclaw_subscribe_module, GBrainTest.OpenclawGatewayStub

# Status-driven lifecycle hook is a no-op in tests — broadcast_status
# fires constantly during provision/recreate and we don't want each
# call to spawn a SessionSubscriber under a DynamicSupervisor that
# doesn't share the test's Ecto sandbox checkout. Tests that want to
# exercise the subscriber call SessionSubscriber.ensure/1 directly.
config :gbrain, :openclaw_lifecycle_module, GBrainTest.OpenclawLifecycleStub

# Configure your database
#
# The MIX_TEST_PARTITION environment variable can be used
# to provide built-in test partitioning in CI environment.
# Run `mix help test` for more information.
config :gbrain, GBrain.Repo,
  username: System.get_env("PGUSER") || System.get_env("USER"),
  password: System.get_env("PGPASSWORD", ""),
  hostname: System.get_env("PGHOST", "localhost"),
  database: "gbrain_test#{System.get_env("MIX_TEST_PARTITION")}",
  pool: Ecto.Adapters.SQL.Sandbox,
  pool_size: System.schedulers_online() * 2

# We don't run a server during test. If one is required,
# you can enable the server option below.
config :gbrain, GBrainWeb.Endpoint,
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
