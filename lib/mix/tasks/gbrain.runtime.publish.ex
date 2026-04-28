defmodule Mix.Tasks.Gbrain.Runtime.Publish do
  @moduledoc """
  Build and push runtime image(s) to the Fly container registry.

      # Single runtime
      mix gbrain.runtime.publish openclaw --tag abc123def --tag latest

      # Every runtime under docker/runtimes/
      mix gbrain.runtime.publish --tag abc123def --tag latest

  Each `--tag` is pushed as
  `registry.fly.io/gbrain-runtime-<id>:<tag>`. CI typically passes
  the commit SHA plus `latest`.

  Authentication: `FLY_API_TOKEN` in the env (or `--token <token>`)
  is piped to `docker login --password-stdin`.

  This task is a thin wrapper around `GBrain.RuntimeImages.publish/2`
  / `publish_all/1` — the build and push logic lives there so the
  app can call it the same way CI does.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Build + push runtime image(s) to registry.fly.io"

  @switches [tag: :keep, token: :string]

  @impl Mix.Task
  def run(args) do
    {opts, positional, invalid} = OptionParser.parse(args, strict: @switches)

    if invalid != [], do: Mix.raise("Unknown options: #{inspect(invalid)}")

    tags = Keyword.get_values(opts, :tag)
    if tags == [], do: Mix.raise("Provide at least one --tag")

    if System.find_executable("docker") == nil do
      Mix.raise("docker is not on PATH — install Docker before publishing")
    end

    publish_opts = [tags: tags, fly_token: opts[:token]]

    result =
      case positional do
        [] ->
          Mix.shell().info("[gbrain.runtime.publish] publishing all runtimes …")
          GBrain.RuntimeImages.publish_all(publish_opts)

        [id] ->
          Mix.shell().info("[gbrain.runtime.publish] publishing #{id} …")
          GBrain.RuntimeImages.publish(id, publish_opts)

        _ ->
          Mix.raise("Usage: mix gbrain.runtime.publish [<id>] --tag <tag> [--tag <tag>]")
      end

    case result do
      :ok ->
        Mix.shell().info(
          IO.ANSI.green() <>
            "[gbrain.runtime.publish] done — tags: #{Enum.join(tags, ", ")}" <>
            IO.ANSI.reset()
        )

      {:error, reason} ->
        Mix.raise("[gbrain.runtime.publish] failed: #{inspect(reason)}")
    end
  end
end
