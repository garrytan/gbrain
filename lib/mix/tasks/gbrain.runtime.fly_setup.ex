defmodule Mix.Tasks.Gbrain.Runtime.FlySetup do
  @moduledoc """
  Ensure Fly apps exist at `registry.fly.io/gbrain-runtime-<id>` for
  every runtime under `docker/runtimes/`. Required before
  `mix gbrain.runtime.publish` can push — Fly's registry refuses
  pushes to paths whose owning app doesn't exist
  (`NAME_UNKNOWN: app repository not found`).

      mix gbrain.runtime.fly_setup            # all runtimes
      mix gbrain.runtime.fly_setup openclaw   # single runtime

  ## Configuration

    * `FLY_ORG` env var (or `--org <slug>`) — the Fly org the
      registry apps should live in. For local invocation, source
      `.env` first; CI passes it via secrets.

  Idempotent — re-running once apps exist is a no-op. Logic lives
  in `GBrain.RuntimeImages.ensure_fly_app/2` (tested via the same
  injectable runner pattern as `publish/2`).
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Create Fly apps that own the runtime image registry paths"

  @switches [org: :string]

  @impl Mix.Task
  def run(args) do
    {opts, positional, invalid} = OptionParser.parse(args, strict: @switches)

    if invalid != [], do: Mix.raise("Unknown options: #{inspect(invalid)}")

    if System.find_executable("fly") == nil do
      Mix.raise("flyctl is not on PATH — install it before running this task")
    end

    opts = [org: opts[:org]] |> Enum.reject(fn {_, v} -> is_nil(v) end)

    result =
      case positional do
        [] ->
          Mix.shell().info("[gbrain.runtime.fly_setup] ensuring all runtime apps …")
          GBrain.RuntimeImages.ensure_fly_apps(opts)

        [id] ->
          Mix.shell().info("[gbrain.runtime.fly_setup] ensuring fly app for #{id} …")
          GBrain.RuntimeImages.ensure_fly_app(id, opts)

        _ ->
          Mix.raise("Usage: mix gbrain.runtime.fly_setup [<id>] [--org <slug>]")
      end

    case result do
      :ok ->
        Mix.shell().info(
          IO.ANSI.green() <>
            "[gbrain.runtime.fly_setup] done — pushes to registry.fly.io/gbrain-runtime-* will now resolve" <>
            IO.ANSI.reset()
        )

      {:error, reason} ->
        Mix.raise("[gbrain.runtime.fly_setup] failed: #{inspect(reason)}")
    end
  end
end
