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

# In tests, capture outgoing mail in process so assertions can use
# Swoosh.TestAssertions (`assert_email_sent/1` etc).
config :gbrain, GBrain.Mailer, adapter: Swoosh.Adapters.Test
config :gbrain, :machine_adapter, GBrain.Infra.Adapters.Stub
config :gbrain, :google_module, GBrainTest.OAuth.GoogleStub
config :gbrain, :overton_gate_open?, true
config :gbrain, :gbrain_health_check, fn _ -> true end
config :gbrain, :gbrain_sleep, fn _ -> :ok end
config :gbrain, :provision_sleep, fn _ -> :ok end
# The Stub machine adapter doesn't run a real openclaw gateway —
# substitute a no-op pairing so provision/recreate tests don't hang
# waiting for a WS connection that's never coming.
config :gbrain, :openclaw_pairing_module, GBrain.Harnesses.OpenClaw.Pairing.Stub
config :gbrain, :openclaw_notes_http_client, GBrain.Harnesses.OpenClaw.Notes.StubClient

# Brain-timeline agent runtime. Tests script events on the Fake
# adapter via `GBrain.Agents.Fake.set_script/1`.
config :gbrain, :agent_adapter, GBrain.Agents.Fake

# Stripe webhook signing bypass for tests — we exercise the dispatch
# pipeline with synthetic events, not real Stripe-signed bodies.
# Production keeps signing_required = true.
config :gbrain, :stripe,
  webhook_signing_required: false,
  webhook_secret: "whsec_test_only"

# Point flyctl at /usr/bin/true so any test path that touches the
# real shell-out (`flyctl wireguard websockets enable` etc.) returns
# instantly instead of hitting the live binary (~1.2s/invocation on
# the dev machine). Tests that care about flyctl behavior either
# override this or use the existing `:plug`/process-dict stubs.
config :gbrain, :flyctl_path, "/usr/bin/true"

# Default Stripe HTTP plug for tests — returns a 401 immediately so
# any test that calls into GBrain.Billing.Stripe without first
# stubbing it doesn't hit the real api.stripe.com (~2s per round-trip
# for DNS + TLS even on a local network). Tests that DO stub Stripe
# (via Req.Test.stub :stripe_client) override this on their conn.
config :gbrain, :stripe_req_opts,
  plug: fn conn ->
    Plug.Conn.send_resp(conn, 401, ~s({"error":{"message":"no stripe stub"}}))
  end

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

# Per-IP rate limiter is off by default in tests — every test request
# is 127.0.0.1 and realistic bursts inside one test would trip the
# bucket. Tests that exercise the limiter explicitly can flip this
# back on with `Application.put_env/3`.
config :gbrain, :rate_limit_enabled, false
