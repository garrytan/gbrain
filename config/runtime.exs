import Config

# config/runtime.exs is executed for all environments, including
# during releases. It is executed after compilation and before the
# system starts, so it is typically used to load production configuration
# and secrets from environment variables or elsewhere. Do not define
# any compile-time configuration in here, as it won't be applied.
# The block below contains prod specific runtime configuration.

# Load .env in dev so credentials in `.env` (Stripe test keys, Google
# OAuth, Cloak key, etc.) are available without sourcing the file
# manually. Each line is `KEY=value`; lines starting with `#` and
# blank lines are ignored. We never overwrite an existing env var so
# `STRIPE_SECRET_KEY=… mix phx.server` still wins.
if config_env() == :dev and File.exists?(".env") do
  ".env"
  |> File.stream!()
  |> Enum.each(fn line ->
    line = String.trim(line)

    case line do
      "" ->
        :ok

      "#" <> _ ->
        :ok

      _ ->
        case String.split(line, "=", parts: 2) do
          [key, value] ->
            key = String.trim(key)
            value = value |> String.trim() |> String.trim("\"") |> String.trim("'")

            if System.get_env(key) == nil do
              System.put_env(key, value)
            end

          _ ->
            :ok
        end
    end
  end)
end

# ## Using releases
#
# If you use `mix release`, you need to explicitly enable the server
# by passing the PHX_SERVER=true when you start it:
#
#     PHX_SERVER=true bin/gstack start
#
# Alternatively, you can use `mix phx.gen.release` to generate a `bin/server`
# script that automatically sets the env var above.
if System.get_env("PHX_SERVER") do
  config :gstack, GStackWeb.Endpoint, server: true
end

config :gstack, GStackWeb.Endpoint,
  http: [port: String.to_integer(System.get_env("PORT", "4000"))]

# Which credentials file to load. The CREDENTIALS_KEY env var carries
# both pieces in one string: `"<name>:<base64key>"` (e.g.
# `"staging:vw2av/..."`). The prefix names the file, the suffix is the
# master key. One env var, no mismatch possible.
#
# When CREDENTIALS_KEY is unset (local dev) or bare (no prefix), fall
# back to the build-time env (Mix.env() → dev/test/prod) to pick the
# file. Local dev reads `<env>.key` from disk, no env var needed.
credentials_file =
  case GStack.Credentials.parse_env_key() do
    {name, _b64} when is_binary(name) -> name
    _ -> to_string(config_env())
  end

# Load encrypted credentials (test.exs configures its own secrets). We skip
# loading when the enc file is missing so that bootstrap tasks like
# `mix credentials.generate` can run on a fresh checkout without chicken-
# and-egg'ing against themselves.
creds =
  cond do
    config_env() == :test ->
      %{}

    File.exists?(GStack.Credentials.enc_path(credentials_file)) ->
      GStack.Credentials.load(credentials_file)

    config_env() == :dev ->
      # Dev fallback: synthesize the creds map from env vars (loaded
      # from .env above). Lets new contributors run the app without
      # generating an encrypted file first.
      %{
        "cloak_key" => System.get_env("CLOAK_KEY", ""),
        "anthropic_api_key" => System.get_env("ANTHROPIC_API_KEY", ""),
        "stripe" => %{
          "secret_key" => System.get_env("STRIPE_SECRET_KEY", ""),
          "publishable_key" => System.get_env("STRIPE_PUBLISHABLE_KEY", "")
        },
        "google_oauth" => %{
          "client_id" => System.get_env("GOOGLE_CLIENT_ID", ""),
          "client_secret" => System.get_env("GOOGLE_CLIENT_SECRET", "")
        }
      }

    true ->
      %{}
  end

# Cloak vault (DB field encryption). Skipped when credentials haven't been
# generated yet; the app won't be able to read encrypted DB fields until
# they exist, which matches the intended bootstrap flow.
if config_env() != :test and creds["cloak_key"] not in [nil, ""] do
  config :gstack, GStack.Vault,
    ciphers: [
      default: {
        Cloak.Ciphers.AES.GCM,
        tag: "AES.GCM.V1",
        key: GStack.Credentials.decode_key!(GStack.Credentials.fetch!(creds, ["cloak_key"]))
      }
    ]
end

# Export credential values that are consumed via System.get_env (e.g. ANTHROPIC_API_KEY,
# which provision_job.ex forwards to tenant containers).
GStack.Credentials.export_env(creds)

# Stripe
stripe = creds["stripe"] || %{}

config :gstack, :stripe,
  secret_key: stripe["secret_key"] || "",
  publishable_key: stripe["publishable_key"] || ""

# OAuth
google = creds["google_oauth"] || %{}

config :gstack, :oauth,
  google: [
    client_id: google["client_id"] || "",
    client_secret: google["client_secret"] || "",
    scopes:
      Application.get_env(:gstack, :oauth)[:google][:scopes] ||
        ~w(openid email profile)
  ]

# Fly Machines adapter — used in staging/prod when a Fly app + token are
# available. Falls through to the compile-time default (Docker in dev,
# Stub in test) when these envs aren't set.
fly_token = System.get_env("FLY_API_TOKEN")
fly_app = System.get_env("FLY_TENANTS_APP")

if fly_token && fly_app do
  config :gstack, :machine_adapter, GStack.Infra.Adapters.Fly

  config :gstack, :fly,
    api_token: fly_token,
    app_name: fly_app,
    region: System.get_env("FLY_TENANTS_REGION", "iad"),
    image: System.get_env("FLY_TENANTS_IMAGE"),
    volume_size_gb: String.to_integer(System.get_env("FLY_TENANTS_VOLUME_GB", "1")),
    cpu_kind: System.get_env("FLY_TENANTS_CPU_KIND", "shared"),
    cpus: String.to_integer(System.get_env("FLY_TENANTS_CPUS", "1")),
    memory_mb: String.to_integer(System.get_env("FLY_TENANTS_MEMORY_MB", "1024"))
end

if config_env() == :prod do
  database_url =
    System.get_env("DATABASE_URL") ||
      raise """
      environment variable DATABASE_URL is missing.
      For example: ecto://USER:PASS@HOST/DATABASE
      """

  maybe_ipv6 = if System.get_env("ECTO_IPV6") in ~w(true 1), do: [:inet6], else: []

  config :gstack, GStack.Repo,
    # ssl: true,
    url: database_url,
    pool_size: String.to_integer(System.get_env("POOL_SIZE") || "10"),
    # For machines with several cores, consider starting multiple pools of `pool_size`
    # pool_count: 4,
    socket_options: maybe_ipv6

  # The secret key base is used to sign/encrypt cookies and other secrets.
  # A default value is used in config/dev.exs and config/test.exs but you
  # want to use a different value for prod and you most likely don't want
  # to check this value into version control, so we use an environment
  # variable instead.
  secret_key_base =
    System.get_env("SECRET_KEY_BASE") ||
      raise """
      environment variable SECRET_KEY_BASE is missing.
      You can generate one by calling: mix phx.gen.secret
      """

  host = System.get_env("PHX_HOST") || "example.com"

  config :gstack, :dns_cluster_query, System.get_env("DNS_CLUSTER_QUERY")

  config :gstack, GStackWeb.Endpoint,
    url: [host: host, port: 443, scheme: "https"],
    http: [
      # Enable IPv6 and bind on all interfaces.
      # Set it to  {0, 0, 0, 0, 0, 0, 0, 1} for local network only access.
      # See the documentation on https://hexdocs.pm/bandit/Bandit.html#t:options/0
      # for details about using IPv6 vs IPv4 and loopback vs public addresses.
      ip: {0, 0, 0, 0, 0, 0, 0, 0}
    ],
    secret_key_base: secret_key_base

  # ## SSL Support
  #
  # To get SSL working, you will need to add the `https` key
  # to your endpoint configuration:
  #
  #     config :gstack, GStackWeb.Endpoint,
  #       https: [
  #         ...,
  #         port: 443,
  #         cipher_suite: :strong,
  #         keyfile: System.get_env("SOME_APP_SSL_KEY_PATH"),
  #         certfile: System.get_env("SOME_APP_SSL_CERT_PATH")
  #       ]
  #
  # The `cipher_suite` is set to `:strong` to support only the
  # latest and more secure SSL ciphers. This means old browsers
  # and clients may not be supported. You can set it to
  # `:compatible` for wider support.
  #
  # `:keyfile` and `:certfile` expect an absolute path to the key
  # and cert in disk or a relative path inside priv, for example
  # "priv/ssl/server.key". For all supported SSL configuration
  # options, see https://hexdocs.pm/plug/Plug.SSL.html#configure/1
  #
  # We also recommend setting `force_ssl` in your config/prod.exs,
  # ensuring no data is ever sent via http, always redirecting to https:
  #
  #     config :gstack, GStackWeb.Endpoint,
  #       force_ssl: [hsts: true]
  #
  # Check `Plug.SSL` for all available options in `force_ssl`.
end
