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
        steps: [:assemble, &copy_credentials/1]
      ]
    ]
  end

  # Bundle the non-dev encrypted credentials files into the release.
  # Why every non-dev env: a single MIX_ENV=prod build deploys to either
  # staging or production by setting `APP_ENV` at the target — runtime.exs
  # picks the matching .yml.enc at boot. Without all candidate files in
  # the artifact, the deploy target can't unlock its own secrets.
  #
  # Why exclude dev: the dev key + ciphertext are committed for
  # local-machine convenience; they should never reach a production
  # artifact, and shipping them would widen the blast radius of any dev
  # key leak. Test creds are excluded for the same reason — they're
  # fakes, but they're test-only.
  defp copy_credentials(release) do
    src_dir = Path.join(File.cwd!(), "config/credentials")
    dest_dir = Path.join(release.path, "config/credentials")

    File.mkdir_p!(dest_dir)

    src_dir
    |> Path.join("*.yml.enc")
    |> Path.wildcard()
    |> Enum.reject(fn path ->
      basename = Path.basename(path)
      basename in ~w(dev.yml.enc test.yml.enc)
    end)
    |> Enum.each(fn src ->
      File.cp!(src, Path.join(dest_dir, Path.basename(src)))
    end)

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
  defp elixirc_paths(:test), do: ["lib", "test/support"]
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
      {:dns_cluster, "~> 0.2.0"},
      {:bandit, "~> 1.5"},
      {:req, "~> 0.5"},
      # WebSocket client for the openclaw gateway operator-role
      # protocol (v3). Lives in packages/openclaw_gateway as a path
      # dependency — Hex-publishable, not gbrain-specific. See
      # docs/openclaw-protocol.md for the upgrade procedure.
      {:openclaw_gateway, path: "packages/openclaw_gateway"},
      {:oban, "~> 2.18"},
      {:cloak_ecto, "~> 1.3"},
      {:earmark, "~> 1.4"},
      {:yaml_elixir, "~> 2.11"},
      {:excoveralls, "~> 0.18", only: :test},
      {:credo, "~> 1.7", only: [:dev, :test], runtime: false},
      {:sobelow, "~> 0.13", only: [:dev, :test], runtime: false},
      {:dialyxir, "~> 1.4", only: [:dev], runtime: false},
      {:mix_audit, "~> 2.1", only: [:dev, :test], runtime: false},
      {:boundary, "~> 0.10", runtime: false}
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
        "ecto.setup",
        "assets.setup",
        "assets.build",
        "gbrain.runtime.build"
      ],
      "ecto.setup": ["ecto.create", "ecto.migrate", "run priv/repo/seeds.exs"],
      "ecto.reset": ["ecto.drop", "ecto.setup"],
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
