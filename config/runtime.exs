import Config

# config/runtime.exs is executed for all environments, including
# during releases. It is executed after compilation and before the
# system starts, so it is typically used to load production configuration
# and secrets from environment variables or elsewhere. Do not define
# any compile-time configuration in here, as it won't be applied.
# The block below contains prod specific runtime configuration.

# Load `.envrc` so it can supply env-var-shaped overrides like PORT
# and (in deployed environments) `CREDENTIALS_KEY`. We don't put
# product secrets in `.envrc` — those live in the encrypted credentials
# file, decrypted by the master key that `.envrc` (or `dev.key` on disk)
# carries. Existing env vars always win.
#
# Format: direnv-style bash, but we only care about `[export ]KEY=VALUE`
# lines. Anything else (direnv helpers like `PATH_add .`, blank lines,
# comments) is silently skipped.
if File.exists?(".envrc") do
  ".envrc"
  |> File.stream!()
  |> Enum.each(fn line ->
    line = line |> String.trim() |> String.replace_prefix("export ", "")

    case line do
      "" ->
        :ok

      "#" <> _ ->
        :ok

      _ ->
        case String.split(line, "=", parts: 2) do
          [key, value] ->
            key = String.trim(key)

            if Regex.match?(~r/^[A-Za-z_][A-Za-z0-9_]*$/, key) do
              value = value |> String.trim() |> String.trim("\"") |> String.trim("'")

              if System.get_env(key) == nil do
                System.put_env(key, value)
              end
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
#     PHX_SERVER=true bin/gbrain start
#
# Alternatively, you can use `mix phx.gen.release` to generate a `bin/server`
# script that automatically sets the env var above.
if System.get_env("PHX_SERVER") do
  config :gbrain, GBrainWeb.Endpoint, server: true
end

config :gbrain, GBrainWeb.Endpoint,
  http: [port: String.to_integer(System.get_env("PORT", "4000"))]

# Pick which credentials to load. Two layouts (see GBrain.Credentials):
#
#   - **Target** (release on Fly): `GBRAIN_TARGET=staging` names the
#     deploy target, `GBRAIN_TARGET_KEY=<base64key>` carries the master
#     key (a Fly secret). Loads `targets/<target>/credentials.yml.enc`.
#
#   - **Mix env** (local dev/test): no GBRAIN_TARGET set; `Mix.env()`
#     picks the file under `config/credentials/<env>.yml.enc`. Master
#     key reads from disk (`<env>.key`).
#
# Test config is self-contained (see config/test.exs); we skip loading
# entirely when MIX_ENV=:test. We also skip when the enc file is
# missing so `mix targets.generate` / `mix credentials.generate` can
# bootstrap on a fresh checkout.
target = System.get_env("GBRAIN_TARGET")

# Tenant Fly apps are named `gbrain-tenant-<target>-<brain.id>`. The
# Fly adapter reads `:gbrain, :target` to build that string and to
# enforce the allowlist on every API call. Set whenever `GBRAIN_TARGET`
# is present (i.e., in deployed releases).
if is_binary(target) and target != "" do
  config :gbrain, :target, target
end

# Enable /dev/assume/:token/visit/*path on every target EXCEPT
# production. This is the single-use identity-assumption route used
# by operators to land on a specific brain as a specific user without
# going through OAuth / magic-link. Production must never have this
# route reachable. See `GBrain.Accounts.AssumeToken`.
if is_binary(target) and target != "" and target != "production" do
  config :gbrain, :assume_routes_enabled, true
end

# Sentry environment tag — keeps staging and production separate in
# the Sentry UI. Only meaningful in deployed releases (where DSN is
# set in prod.exs); dev/test never load this file with a target.
if config_env() == :prod and is_binary(target) and target != "" do
  config :sentry, environment_name: target
end

# Active gates + per-gate parameters for this target. Loaded from
# `targets/<target>/manifest.exs` if present; the gate list is
# overridable via `GBRAIN_GATES` env var (comma-separated atoms) for
# local testing. See `GBrain.Target.Manifest`.
#
# `mix test` skips this so tests can manage their own state via
# Application.put_env without the file loader fighting them.
if config_env() != :test do
  manifest = GBrain.Target.Manifest.load!(target)
  config :gbrain, :gates, manifest.gates
  config :gbrain, :waitlist_auto_approve, manifest.waitlist_auto_approve
  config :gbrain, :runtime_image_overrides, manifest.runtime_image_overrides
end

# Optional override for the /admin allow-list. Comma-separated emails;
# whitespace tolerated. Overrides the static list in config.exs entirely.
case System.get_env("GBRAIN_ADMIN_EMAILS") do
  nil ->
    :ok

  csv ->
    emails =
      csv
      |> String.split(",", trim: true)
      |> Enum.map(&(&1 |> String.trim() |> String.downcase()))
      |> Enum.reject(&(&1 == ""))

    if emails != [] do
      config :gbrain, :admin_emails, emails
    end
end

creds =
  cond do
    config_env() == :test ->
      %{}

    is_binary(target) and target != "" ->
      if File.exists?(GBrain.Credentials.target_enc_path(target)) do
        GBrain.Credentials.load_target(target)
      else
        %{}
      end

    File.exists?(GBrain.Credentials.mix_env_enc_path(config_env())) ->
      GBrain.Credentials.load_mix_env(config_env())

    true ->
      %{}
  end

# Cloak vault (DB field encryption). Skipped when credentials haven't been
# generated yet; the app won't be able to read encrypted DB fields until
# they exist, which matches the intended bootstrap flow.
if config_env() != :test and creds["cloak_key"] not in [nil, ""] do
  config :gbrain, GBrain.Vault,
    ciphers: [
      default: {
        Cloak.Ciphers.AES.GCM,
        tag: "AES.GCM.V1",
        key: GBrain.Credentials.decode_key!(GBrain.Credentials.fetch!(creds, ["cloak_key"]))
      }
    ]
end

# Gate-bypass token secret. Used by `GBrain.Gates.Token` to mint +
# verify short-lived JWTs that punch through the `:closed` gate (and
# any future gate that opts into the token mechanism). Different per
# target — leaking the staging secret can't be used against
# production. Missing secret = gate has no bypass path; anonymous
# traffic gets walled with no escape hatch.
config :gbrain, :gate_secret, creds["gate_secret"]

# Stripe
stripe = creds["stripe"] || %{}

config :gbrain, :stripe,
  secret_key: stripe["secret_key"] || "",
  publishable_key: stripe["publishable_key"] || "",
  # Stripe webhook signing secret (whsec_...). Webhook signature
  # verification is REQUIRED in non-test envs — leaving the secret
  # empty here means the webhook endpoint will fail-closed on first
  # delivery, which is the correct security posture. Test env opts
  # out via config/test.exs because we synthesize webhook events
  # without real Stripe-signed bodies.
  webhook_secret: stripe["webhook_secret"] || "",
  webhook_signing_required: config_env() != :test

# Garry's List ChangeSet edit bridge (MCP). base_url points at the GL app;
# api_key is GL's MCP bearer token. Env vars win for local/dev so you can
# point at a local GL without touching credentials.
gl = creds["garryslist"] || %{}

config :gbrain, :garryslist,
  base_url: System.get_env("GARRYSLIST_BASE_URL") || gl["base_url"] || "http://localhost:3000",
  # Container/MCP propose token (injected into the GL-org brain). The
  # propose path was already per-key correct — left untouched.
  api_key: System.get_env("GARRYSLIST_API_KEY") || gl["api_key"] || "",
  # Server-side confirm token: a GL ApiKey scoped change_sets:read +
  # change_sets:write. Held ONLY here, never injected into the brain
  # container — this is the credential that authorizes editing GL.
  write_token: System.get_env("GARRYSLIST_WRITE_TOKEN") || gl["write_token"] || "",
  # Only orgs whose auto_join_domain matches get GL editing wired into
  # their brain. Derived from the first GL-domain user's email, so this
  # is the reliable key for "the Garry's List org".
  org_domain: System.get_env("GARRYSLIST_ORG_DOMAIN") || gl["org_domain"] || "garryslist.org"

# Inference proxy — real provider keys held here, never on tenant VMs.
# The brain/harness runtimes call `<tenant_base_url>/inference/<provider>/...`
# with a per-consumer token; we re-sign with these keys at the edge.
#
# `tenant_base_url` is the URL THE TENANT VM uses to reach the mothership
# (`host.docker.internal` in dev so containers reach the host's port; the
# canonical public URL in staging/prod). Explicitly settable via
# INFERENCE_TENANT_BASE_URL.
inference_tenant_base =
  System.get_env("INFERENCE_TENANT_BASE_URL") ||
    case config_env() do
      :prod -> "https://#{System.get_env("PHX_HOST") || "example.com"}"
      _ -> "http://host.docker.internal:#{System.get_env("PORT", "4300")}"
    end

config :gbrain, :inference,
  anthropic_api_key: creds["anthropic_api_key"] || System.get_env("ANTHROPIC_API_KEY") || "",
  openai_api_key: creds["openai_api_key"] || System.get_env("OPENAI_API_KEY") || "",
  tenant_base_url: inference_tenant_base,
  # Per-consumer monthly spend ceiling (cents). The plan's
  # `inference.threshold_cents` is clamped to this floor, so a
  # fat-finger in plan frontmatter can't widen the cap past the
  # safety net. Sized above the Savant plan's $5000 threshold so
  # the highest legitimate tier doesn't get clamped. Tunable per
  # target via INFERENCE_MAX_THRESHOLD_CENTS.
  max_threshold_cents:
    String.to_integer(System.get_env("INFERENCE_MAX_THRESHOLD_CENTS") || "1000000"),
  # Where the threshold-tripped alert email goes. Internal-only — not
  # a customer-facing address. Override per target via
  # INFERENCE_ALERT_TO if a different inbox should get paged.
  alert_to: System.get_env("INFERENCE_ALERT_TO") || "staff@overton.xyz"

# Transactional email — Resend via Finch. When credentials carry a
# `resend.api_key`, we switch the mailer adapter at runtime; otherwise
# the build-time default (Local in dev, Test in test, no-op otherwise)
# stays in effect so a missing key never crashes boot.
#
# `from` is the envelope sender on every outgoing message. Must match
# a verified domain in the Resend dashboard (DNS records published).
resend = creds["resend"] || %{}

if is_binary(resend["api_key"]) and resend["api_key"] != "" do
  config :gbrain, GBrain.Mailer,
    adapter: Swoosh.Adapters.Resend,
    api_key: resend["api_key"]
end

config :gbrain, :mail,
  from_name: resend["from_name"] || "gbrain",
  from_address: resend["from_address"] || "noreply@gbrain.io"

# Tigris (S3-compatible) bucket for press plates — brand sketches +
# operator-generated artifacts. One bucket shared across dev / staging /
# production so a sketch generated in dev can be referenced from the
# production marketing site without a priv/static promote step. Keys
# are bucket-scoped — they don't carry Fly-org permission.
tigris = creds["tigris"] || %{}

config :gbrain, :tigris,
  access_key_id: tigris["access_key_id"] || System.get_env("AWS_ACCESS_KEY_ID") || "",
  secret_access_key: tigris["secret_access_key"] || System.get_env("AWS_SECRET_ACCESS_KEY") || "",
  bucket: tigris["bucket"] || System.get_env("BUCKET_NAME") || "",
  endpoint_url:
    tigris["endpoint_url"] || System.get_env("AWS_ENDPOINT_URL_S3") ||
      "https://fly.storage.tigris.dev",
  region: tigris["region"] || System.get_env("AWS_REGION") || "auto"

# Swoosh uses Finch as its HTTP client for API-based adapters (Resend,
# Postmark, …). Tell it which named pool to use; the pool itself is
# started in GBrain.Application.
config :swoosh, :api_client, Swoosh.ApiClient.Finch
config :swoosh, finch_name: GBrain.Finch

# OAuth
google = creds["google_oauth"] || %{}

config :gbrain, :oauth,
  google: [
    client_id: google["client_id"] || "",
    client_secret: google["client_secret"] || "",
    scopes:
      Application.get_env(:gbrain, :oauth)[:google][:scopes] ||
        ~w(openid email profile)
  ]

# Fly Machines adapter — used in staging/prod when a Fly API token + org
# are available. Each brain gets its own Fly app named
# `gbrain-tenant-<target>-<brain.id>`, created on demand by the adapter
# (`ensure_app/1`); there's no shared tenants app. Falls through to the
# compile-time default (Docker in dev, Stub in test) when these envs
# aren't set.
fly_token = System.get_env("FLY_API_TOKEN")
fly_org = System.get_env("FLY_ORG")

# Fail fast: a deployed release (GBRAIN_TARGET set) must run on the
# Fly adapter. If the operator forgot to set FLY_API_TOKEN/FLY_ORG,
# the build-time default is `Docker`, which would crash on first
# provision when there's no docker daemon. Better to refuse to boot
# than to bake the misconfiguration into a running mothership.
if is_binary(target) and target != "" do
  if !fly_token or !fly_org do
    raise """
    GBRAIN_TARGET=#{target} is set, so this release expects to run on
    the Fly Machines adapter, but FLY_API_TOKEN and/or FLY_ORG are
    missing.

    Set both via `mix targets.fly_secrets #{target}` (which reads
    targets/#{target}/secrets.env), or via `fly secrets set
    FLY_API_TOKEN=... FLY_ORG=... --app gbrain-#{target}`.
    """
  end
end

if fly_token && fly_org do
  config :gbrain, :machine_adapter, GBrain.Infra.Adapters.Fly

  # Image, machine size, RAM, and volume size come from plan
  # frontmatter (`priv/plans/<id>/plan.md`), not env vars — see
  # `GBrain.Brains.plan_opts/1`. Only the platform-wide config
  # (token, org, default region) lives here.
  config :gbrain, :fly,
    api_token: fly_token,
    org_slug: fly_org,
    region: System.get_env("FLY_TENANTS_REGION", "ord")

  # Hourly drift check — reconciles live Fly state against the brains
  # DB. Logs warnings on orphan/missing/unknown apps but never deletes
  # anything. Only enabled in deployed targets where a real Fly adapter
  # is configured; in dev/test the worker would no-op anyway because
  # the Docker/Stub adapters return `[]` from `list_org_apps/0`.
  config :gbrain, Oban,
    engine: Oban.Engines.Basic,
    queues: [default: 10, provisioning: 2, health: 5],
    repo: GBrain.Repo,
    plugins: [
      {Oban.Plugins.Cron,
       crontab: [
         {"0 * * * *", GBrain.Workers.TenantAppDrift},
         # Daily metering reconciliation — 06:00 UTC is a quiet window
         # across all our customer time zones. See
         # `GBrain.Workers.MeteringReconcile`.
         {"0 6 * * *", GBrain.Workers.MeteringReconcile}
       ]}
    ]
end

if config_env() == :prod do
  database_url =
    System.get_env("DATABASE_URL") ||
      raise """
      environment variable DATABASE_URL is missing.
      For example: ecto://USER:PASS@HOST/DATABASE
      """

  maybe_ipv6 = if System.get_env("ECTO_IPV6") in ~w(true 1), do: [:inet6], else: []

  config :gbrain, GBrain.Repo,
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

  # Canonical host for the redirect plug. We set it to PHX_HOST when
  # CANONICAL_HOST isn't explicitly provided, which means a deploy
  # only redirects when its incoming request host doesn't match
  # PHX_HOST (e.g. gbrain-production.fly.dev → gbrain.io once
  # PHX_HOST=gbrain.io). Set CANONICAL_HOST="" in fly.toml to opt
  # an environment out (staging is one example today).
  config :gbrain, :canonical_host, System.get_env("CANONICAL_HOST", host)

  # Public-facing base URL for the mothership at this target — read
  # by GBrain.* code (e.g., the welcome email worker) that needs to
  # construct an https://<host>/path link without referencing
  # `GBrainWeb.Endpoint` (boundary forbids).
  config :gbrain, :public_base_url, "https://#{host}"

  config :gbrain, :dns_cluster_query, System.get_env("DNS_CLUSTER_QUERY")

  config :gbrain, GBrainWeb.Endpoint,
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
  #     config :gbrain, GBrainWeb.Endpoint,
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
  #     config :gbrain, GBrainWeb.Endpoint,
  #       force_ssl: [hsts: true]
  #
  # Check `Plug.SSL` for all available options in `force_ssl`.
end
