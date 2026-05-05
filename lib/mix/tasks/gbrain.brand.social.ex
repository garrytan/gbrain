defmodule Mix.Tasks.Gbrain.Brand.Social do
  @moduledoc """
  Generate the 1000×1000 PNG square avatars under
  `priv/static/branding/` — the "g" mark composited onto each of the
  four brand-color surfaces. Socials don't accept SVG, so PNG only.

      mix gbrain.brand.social

  Outputs (committed):

      priv/static/branding/gbrain-social-paper.png
      priv/static/branding/gbrain-social-ink.png
      priv/static/branding/gbrain-social-terracotta.png
      priv/static/branding/gbrain-social-sage.png

  Re-run after editing the brand-color tokens in `assets/css/app.css`
  or after regenerating the source g-mark.

  Requires `bun` and `rsvg-convert` on PATH.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: []

  @shortdoc "Regenerates the 1000px social-square PNGs"

  @impl Mix.Task
  def run(_args) do
    require_executable!("bun")
    require_executable!("rsvg-convert")

    ensure_node_modules!()

    Mix.shell().info("[gbrain.brand.social] generating…")

    {output, status} =
      System.cmd("bun", ["social.mjs"],
        cd: Path.expand("priv/brand"),
        stderr_to_stdout: true
      )

    Mix.shell().info(output)

    if status != 0 do
      Mix.raise("bun social.mjs exited with #{status}")
    end
  end

  defp require_executable!(name) do
    unless System.find_executable(name) do
      Mix.raise("""
      `#{name}` is not on PATH. Install it before running this task.
        bun:           https://bun.sh
        rsvg-convert:  brew install librsvg
      """)
    end
  end

  # Check for `node_modules/culori` specifically rather than just
  # `node_modules`: an earlier `mix gbrain.brand.wordmark` run will
  # have populated `node_modules` with fontkit but not culori.
  defp ensure_node_modules!() do
    if File.dir?("priv/brand/node_modules/culori") do
      :ok
    else
      Mix.shell().info("[gbrain.brand.social] installing bun deps…")

      {output, status} =
        System.cmd("bun", ["install"],
          cd: Path.expand("priv/brand"),
          stderr_to_stdout: true
        )

      if status != 0 do
        Mix.shell().info(output)
        Mix.raise("bun install failed")
      end
    end
  end
end
