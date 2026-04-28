defmodule Mix.Tasks.Gbrain.Runtime.Build do
  @moduledoc """
  Build the brain runtime Docker image(s) for local provisioning.

      mix gbrain.runtime.build              # builds every runtime under docker/runtimes/
      mix gbrain.runtime.build openclaw     # builds a single runtime by id

  Each runtime is tagged twice:

    * `gbrain-runtime-<id>:dev` — the agent-namespaced scheme that
      matches the registry path plans pin in their `docker.image:`
      frontmatter.
    * `gbrain-runtime:dev` — the legacy single-agent tag the dev
      `Infra.Adapters.Docker` adapter still hardcodes.

  Wired into `mix setup` so first-time clones pick it up. Re-run
  after editing anything under `docker/runtimes/<id>/` to refresh
  the local image.

  Skips silently if Docker isn't running — the rest of the dev loop
  works without a runtime image; you just can't actually provision a
  brain. Run `docker version` first if this task seems unhappy.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Builds runtime image(s) locally for dev provisioning"

  @impl Mix.Task
  def run(args) do
    case System.find_executable("docker") do
      nil ->
        Mix.shell().info(
          IO.ANSI.yellow() <>
            "[gbrain.runtime.build] docker is not on PATH — skipping image build" <>
            IO.ANSI.reset()
        )

      _docker ->
        runtimes =
          case args do
            [] -> GBrain.RuntimeImages.list()
            ids -> Enum.map(ids, &GBrain.RuntimeImages.fetch!/1)
          end

        if runtimes == [] do
          Mix.shell().info(
            IO.ANSI.yellow() <>
              "[gbrain.runtime.build] no runtimes found under docker/runtimes/" <>
              IO.ANSI.reset()
          )
        end

        Enum.each(runtimes, &build_one/1)
    end
  end

  defp build_one(%{id: id}) do
    Mix.shell().info("[gbrain.runtime.build] building #{id} …")

    case GBrain.RuntimeImages.build(id) do
      :ok ->
        Mix.shell().info(
          IO.ANSI.green() <>
            "[gbrain.runtime.build] built gbrain-runtime-#{id}:dev (+ legacy gbrain-runtime:dev)" <>
            IO.ANSI.reset()
        )

      {:error, {:docker_build_failed, status}} ->
        Mix.raise("[gbrain.runtime.build] docker build for #{id} exited with status #{status}")

      {:error, reason} ->
        Mix.raise("[gbrain.runtime.build] failed for #{id}: #{inspect(reason)}")
    end
  end
end
