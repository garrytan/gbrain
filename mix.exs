defmodule GBrain.MixProject do
  use Mix.Project

  def project do
    [
      app: :gbrain,
      version: "0.1.0",
      elixir: "~> 1.15",
      elixirc_paths: elixirc_paths(Mix.env()),
      start_permanent: Mix.env() == :prod,
      aliases: aliases(),
      deps: deps(),
      boundary: [
        default: [
          # Make :boundary check tenant-runtime HTTP at compile time:
          # any module that pattern-matches on Req.Response or calls
          # Req.<verb> must list Req in its boundary deps. Application
          # contexts (Memories, Harnesses) deliberately don't list it
          # — they have to go through Machines.http_* / Machines.exec
          # for tenant traffic. Compile fails on direct Req use.
          check: [apps: [{:req, :runtime}]]
        ]
      ],
      compilers: [:phoenix_live_view, :boundary] ++ Mix.compilers(),
      listeners: [Phoenix.CodeReloader],
      releases: releases(),
      test_coverage: [tool: ExCoveralls],
      dialyzer: [
        plt_file: {:no_warn, "priv/plts/dialyzer.plt"},
        plt_add_apps: [:mix, :ex_unit]
      ]
    ]
  end

  defp releases do
    [
      gbrain: [
        steps: [&package_sentry_source/1, :assemble, &copy_credentials/1]
      ]
    ]
  end

  # Bake source-code context into the release before assembly so
  # Sentry stacktraces show actual file/line snippets instead of
  # bare module/function names. Runs at build time; the packaged
  # blob ships inside the release alongside compiled BEAM files.
  # See `mix help sentry.package_source_code`.
  defp package_sentry_source(release) do
    Mix.Task.run("sentry.package_source_code")
    release
  end

  # Bundle the non-dev encrypted credentials files into the release.
  # Why every non-dev env: a single MIX_ENV=prod build deploys to either
  # staging or production by setting `APP_ENV` at the target — runtime.exs
  # picks the matching .yml.enc at boot. Without all candidate files in
  # the artifact, the deploy target can't unlock its own secrets.
  #
  # Ships every deploy target's `credentials.yml.enc` into the release
  # so a single image can serve any target — `GBRAIN_TARGET` at runtime
  # picks which file to unlock. Dev/test credentials live under
  # `config/credentials/` (different layout, see GBrain.Credentials)
  # and never enter production artifacts.
  #
  # Master `*.key` files are *not* shipped — they're per-target Fly
  # secrets, supplied at runtime via `GBRAIN_TARGET_KEY`.
  defp copy_credentials(release) do
    src_dir = Path.join(File.cwd!(), "targets")
    dest_dir = Path.join(release.path, "targets")

    if File.dir?(src_dir) do
      File.mkdir_p!(dest_dir)

      # Per-target files we ship with the release:
      #   * credentials.yml.enc — encrypted secrets, decrypted at boot
      #   * manifest.exs        — non-secret deploy posture (active
      #                           gates + per-gate config). See
      #                           GBrain.Target.Manifest.
      ["*/credentials.yml.enc", "*/manifest.exs"]
      |> Enum.flat_map(&Path.wildcard(Path.join(src_dir, &1)))
      |> Enum.each(fn src ->
        target_name = src |> Path.dirname() |> Path.basename()
        target_dest = Path.join(dest_dir, target_name)
        File.mkdir_p!(target_dest)
        File.cp!(src, Path.join(target_dest, Path.basename(src)))
      end)
    end

    release
  end

  # Configuration for the OTP application.
  #
  # Type `mix help compile.app` for more information.
  def application do
    [
      mod: {GBrain.Application, []},
      extra_applications: [:logger, :runtime_tools]
    ]
  end

  def cli do
    [
      preferred_envs: [
        precommit: :test,
        coveralls: :test,
        "coveralls.json": :test,
        "coveralls.html": :test,
        "coveralls.detail": :test,
        sobelow: :test
      ]
    ]
  end

  # Specifies which paths to compile per environment.
  # `credo_checks/` holds custom Credo checks; only compiled in
  # dev + test where the credo dep is available.
  defp elixirc_paths(:test), do: ["lib", "credo_checks", "test/support"]
  defp elixirc_paths(:dev), do: ["lib", "credo_checks"]
  defp elixirc_paths(_), do: ["lib"]

  # Specifies your project dependencies.
  #
  # Type `mix help deps` for examples and options.
  defp deps do
    [
      {:phoenix, "~> 1.8.5"},
      {:phoenix_ecto, "~> 4.5"},
      {:ecto_sql, "~> 3.13"},
      {:postgrex, ">= 0.0.0"},
      {:phoenix_html, "~> 4.1"},
      {:phoenix_live_reload, "~> 1.2", only: :dev},
      {:phoenix_live_view, "~> 1.1.0"},
      {:lazy_html, ">= 0.1.0", only: :test},
      {:phoenix_live_dashboard, "~> 0.8.3"},
      {:esbuild, "~> 0.10", runtime: Mix.env() == :dev},
      {:tailwind, "~> 0.3", runtime: Mix.env() == :dev},
      {:heroicons,
       github: "tailwindlabs/heroicons",
       tag: "v2.2.0",
       sparse: "optimized",
       app: false,
       compile: false,
       depth: 1},
      {:telemetry_metrics, "~> 1.0"},
      {:telemetry_poller, "~> 1.0"},
      {:jason, "~> 1.2"},
      # Sentry error/event capture. `:hackney` is the HTTP client the
      # Sentry SDK ships with by default; we keep that as a separate
      # dep so the SDK isn't silently using whatever HTTP lib is on
      # the BEAM at boot time.
      {:sentry, "~> 10.2"},
      {:hackney, "~> 1.8"},
      {:dns_cluster, "~> 0.2.0"},
      {:bandit, "~> 1.5"},
      {:req, "~> 0.5"},
      # S3-compatible object storage (Tigris) for the press-plates
      # bucket. ReqS3 plugs into Req — keeps the entire HTTP stack on
      # Req + Finch, same fake-via-:plug story tests already use
      # everywhere else. SigV4 itself ships in Req.
      {:req_s3, "~> 0.2"},
      # ImageMagick wrapper for press-plate variants (300x300,
      # 640x640, …). The mothership Dockerfile installs imagemagick;
      # in dev we rely on the host `convert` binary.
      {:mogrify, "~> 0.9"},
      # JWT minting for short-lived per-request bearer tokens to the
      # in-brain HTTP server (see GBrain.OpenClaw.JWT). Joken is the
      # mature Phoenix-ecosystem default; pinning HS256 keeps us
      # clear of the well-known JWT algorithm-confusion footguns.
      {:joken, "~> 2.6"},
      # Owner-tracked test fakes (StubClient ↔ LiveView spawn). Mox
      # uses the same primitive — designs the cross-process state
      # race out of the suite by routing reads through $callers
      # instead of a global ETS table. Already a transitive dep via
      # Sentry; declared here so test/support can reach for it.
      {:nimble_ownership, "~> 1.0"},
      # WebSocket client for the openclaw gateway operator-role
      # protocol (v3). Lives in packages/openclaw_gateway as a path
      # dependency — Hex-publishable, not gbrain-specific. See
      # docs/openclaw-protocol.md for the upgrade procedure.
      {:openclaw_gateway, path: "packages/openclaw_gateway"},
      # Folder-of-files → navigable site. Shape mirrors a publishable
      # Hex package; lives in-tree until we decide it's externally
      # useful enough to publish. First consumer is /docs/brain/*.
      # See packages/sitepress/README.md for the roadmap.
      {:sitepress, path: "packages/sitepress"},
      {:oban, "~> 2.18"},
      {:cloak_ecto, "~> 1.3"},
      {:earmark, "~> 1.4"},
      # Earmark passes raw HTML through (including <script>, javascript:
      # URLs, on* attribute handlers). Anything we render via
      # Earmark + Phoenix.HTML.raw — user-typed chat messages, agent
      # replies, customer-uploaded notes/records — flows through this
      # sanitizer first. See GBrainWeb.Workspace.SafeMarkdown.
      {:html_sanitize_ex, "~> 1.4"},
      {:yaml_elixir, "~> 2.11"},
      # Time zone database for DateTime.from_naive/2 with named zones —
      # required by GBrain.Sources.Adapters.* to localize portal-native
      # timestamps (Legistar's "America/Los_Angeles" etc.) instead of
      # silently UTC-shifting them.
      {:tzdata, "~> 1.1"},
      # Transactional email. Swoosh.Adapters.Local renders sent mail at
      # /dev/mailbox in dev; Swoosh.Adapters.Test captures in tests;
      # Swoosh.Adapters.Resend ships real mail in staging/prod via Finch.
      # Finch is also a useful general-purpose HTTP pool — we keep one
      # named pool dedicated to Swoosh so mail throughput can't starve
      # other callers (and vice versa).
      {:swoosh, "~> 1.16"},
      {:finch, "~> 0.18"},
      {:excoveralls, "~> 0.18", only: :test},
      {:stream_data, "~> 1.0", only: :test},
      {:credo, "~> 1.7", only: [:dev, :test], runtime: false},
      {:sobelow, "~> 0.13", only: [:dev, :test], runtime: false},
      {:dialyxir, "~> 1.4", only: [:dev, :test], runtime: false},
      {:mix_audit, "~> 2.1", only: [:dev, :test], runtime: false},
      {:boundary, "~> 0.10", runtime: false},
      # Program-dependence graph + release-safety checks: data-flow /
      # taint / impact / call-graph analysis on top of what `:boundary`
      # enforces. `mix reach.inspect` prints the interactive HTML
      # report; the report-tier CI job runs `mix reach.check --arch
      # --smells` non-blocking. See docs/guardrails.md.
      {:reach, "~> 2.4", only: [:dev, :test], runtime: false},
      # One mix task to run the full local gate set — format, compile
      # warnings, credo, sobelow, dialyzer, mix_audit, tests. Kills
      # local-vs-CI drift: `mix check` is what CI runs. Config in
      # `.check.exs` at the repo root.
      {:ex_check, "~> 0.16", only: [:dev, :test], runtime: false},
      # Terminal-based observer. Attaches to a remote BEAM via
      # `mix gbrain.console TARGET=<t>` + `:observer_cli.start/0` —
      # live process / supervision-tree / memory inspection on staging
      # or production. Beats grep + log timestamps when triaging a
      # stuck process. See docs/operating-targets.md for the recipe.
      {:observer_cli, "~> 1.8"},
      # Recon is the underlying BEAM-introspection library that
      # observer_cli builds on. Pinned explicitly so calls like
      # `:recon.proc_count(:memory, 10)` from a remote IEx survive
      # an observer_cli swap. See docs/operating-targets.md.
      {:recon, "~> 2.5"},
      # MCP server that exposes the running dev Phoenix app for
      # in-session introspection — eval Elixir, fetch logs, inspect
      # processes/docs. Dev-only; plugged at the top of the endpoint
      # so the MCP route is reachable without going through the full
      # plug pipeline. Replaces ad-hoc IEx probe scripts. See
      # docs/guardrails.md.
      {:tidewave, "~> 0.5", only: :dev},
      # File-watch test runner. `mix test.watch` reruns tests on save —
      # tightens the fix-bug loop (failing test → fix → green) without
      # the manual `mix test path/to/file.exs:LINE` repeat. Dev/test
      # only, never in a release.
      {:mix_test_watch, "~> 1.2", only: [:dev, :test], runtime: false},
      # Web UI for Oban — queue depth, retries, failures, kill/retry
      # buttons. Mounted at /ministry/oban behind the existing
      # require_admin gate. Triaging a stuck provisioning job is
      # faster from a UI than from `mix gbrain.harness.diag` + SQL.
      {:oban_web, "~> 2.12"}
    ]
  end

  # Aliases are shortcuts or tasks specific to the current project.
  # For example, to install project dependencies and perform other setup tasks, run:
  #
  #     $ mix setup
  #
  # See the documentation for `Mix` for more info on aliases.
  defp aliases do
    [
      setup: [
        "deps.get",
        # Fetch config/credentials/dev.key from 1Password if it's not on
        # disk yet (no-op once it is, and op-free in that case) — so a
        # fresh clone is `op signin` then `mix setup`, nothing in between.
        "gbrain.bootstrap dev",
        "ecto.setup",
        "assets.setup",
        "assets.build",
        "gbrain.runtime.build"
      ],
      "ecto.setup": ["ecto.create", "ecto.migrate", "run priv/repo/seeds.exs"],
      "ecto.reset": ["ecto.drop", "ecto.setup"],
      # `mix structure.refresh` regenerates `priv/repo/structure.sql`
      # from the current migration set. Run after adding/changing a
      # migration, then commit the snapshot. CI's `schema-drift` gate
      # fails any PR where the snapshot is out of date.
      #
      # The trailing `cmd ./bin/normalize-structure-sql` step strips
      # non-deterministic content pg_dump emits (random `\restrict`
      # tokens, the `-- Dumped from version X.Y` banner, the pg17-only
      # `SET transaction_timeout = 0;` line). Without normalization,
      # the snapshot drifts every run + diverges between dev (typically
      # pg17) and CI (pg16) over cosmetic lines that don't reflect
      # actual schema changes. CI runs the same normalize step before
      # the diff so the two sides are comparing apples to apples.
      "structure.refresh": [
        "cmd MIX_ENV=test mix ecto.reset",
        "cmd MIX_ENV=test mix ecto.dump",
        "cmd ./bin/normalize-structure-sql"
      ],
      test: ["ecto.create --quiet", "ecto.migrate --quiet", "test"],
      "assets.setup": ["tailwind.install --if-missing", "esbuild.install --if-missing"],
      "assets.build": ["compile", "tailwind gbrain", "esbuild gbrain"],
      "assets.deploy": [
        "tailwind gbrain --minify",
        "esbuild gbrain --minify",
        "phx.digest"
      ],
      precommit: ["compile --warnings-as-errors", "deps.unlock --unused", "format", "test"]
    ]
  end
end
