defmodule Mix.Tasks.Gbrain.Runtime.Build do
  @moduledoc """
  Build the brain runtime Docker image used by the Docker adapter in
  dev. Tagged `gbrain-runtime:dev` — that's the tag
  `GBrain.Infra.Adapters.Docker` looks for when provisioning a brain.

      mix gbrain.runtime.build

  Wired into `mix setup` so first-time clones pick it up automatically.
  Re-run after editing `docker/runtimes/openclaw/Dockerfile` (or any of
  its siblings) to refresh the local image.

  Skips silently if Docker isn't running — the rest of the dev loop
  works without a runtime image; you just can't actually provision a
  brain. Run `docker version` first if this task seems unhappy.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: []

  @shortdoc "Builds the gbrain-runtime:dev image for local provisioning"

  @impl Mix.Task
  def run(_args) do
    case System.find_executable("docker") do
      nil ->
        Mix.shell().info(
          IO.ANSI.yellow() <>
            "[gbrain.runtime.build] docker is not on PATH — skipping image build" <>
            IO.ANSI.reset()
        )

      docker ->
        Mix.shell().info("[gbrain.runtime.build] building gbrain-runtime:dev …")

        # Build context is the project root because the Dockerfile COPY's
        # paths like `priv/recipes` and
        # `docker/runtimes/openclaw/email-collector/` — passing a subdir as
        # context would put those out of reach.
        case System.cmd(
               docker,
               [
                 "build",
                 "-t",
                 "gbrain-runtime:dev",
                 "-f",
                 "docker/runtimes/openclaw/Dockerfile",
                 "."
               ],
               into: IO.stream(:stdio, :line),
               stderr_to_stdout: true
             ) do
          {_, 0} ->
            Mix.shell().info(
              IO.ANSI.green() <>
                "[gbrain.runtime.build] built gbrain-runtime:dev" <>
                IO.ANSI.reset()
            )

          {_, status} ->
            Mix.shell().error("[gbrain.runtime.build] docker build exited with status #{status}")

            Mix.raise("brain runtime image build failed")
        end
    end
  end
end
