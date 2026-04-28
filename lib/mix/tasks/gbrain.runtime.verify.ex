defmodule Mix.Tasks.Gbrain.Runtime.Verify do
  @moduledoc """
  Verify every plan's pinned runtime image resolves in its registry.

      mix gbrain.runtime.verify

  Walks every `priv/plans/<id>/plan.md`, reads `docker.image:`, and
  runs `docker manifest inspect` per unique image. Exits non-zero
  if any image is missing — used by the runtime-image gate workflow
  on PRs that touch plans or runtime sources.

  Authentication: `FLY_API_TOKEN` in the env (or `--token <token>`)
  is piped to `docker login --password-stdin` for `registry.fly.io/`
  images. Public registries don't need a token.

  Logic lives in `GBrain.RuntimeImages.verify_plan_images/1`.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Check every plan's docker.image: exists in its registry"

  @switches [token: :string]

  @impl Mix.Task
  def run(args) do
    {opts, _, invalid} = OptionParser.parse(args, strict: @switches)

    if invalid != [], do: Mix.raise("Unknown options: #{inspect(invalid)}")

    if System.find_executable("docker") == nil do
      Mix.raise("docker is not on PATH — needed to inspect manifests")
    end

    case GBrain.RuntimeImages.verify_plan_images(fly_token: opts[:token]) do
      :ok ->
        Mix.shell().info(
          IO.ANSI.green() <>
            "[gbrain.runtime.verify] all plan-pinned images resolve in their registry" <>
            IO.ANSI.reset()
        )

      {:error, %{missing: missing}} ->
        Mix.shell().error("[gbrain.runtime.verify] missing images:")
        Enum.each(missing, fn img -> Mix.shell().error("  • #{img}") end)

        Mix.raise(
          "Plan-pinned images missing — bump them only after the runtime-image workflow has published the corresponding tag, " <>
            "or run `mix gbrain.runtime.publish <id> --tag <tag>` locally."
        )

      {:error, reason} ->
        Mix.raise("[gbrain.runtime.verify] failed: #{inspect(reason)}")
    end
  end
end
