defmodule Mix.Tasks.Gbrain.Brand.Icons do
  @moduledoc """
  Regenerate the gbrain favicons + app icons (PWA + Apple Touch) under
  `priv/static/icons/` from the "g" monogram in
  `priv/static/branding/gbrain-mark-g.svg`.

      mix gbrain.brand.icons

  The actual SVG wrapping + rasterization lives in
  `priv/brand/icons.mjs` because rsvg-convert is what we use across the
  rest of the brand pipeline (wordmark, social). This task is the
  documented entrypoint: it ensures bun deps are installed and hands off
  to bun.

  Outputs (committed):

      priv/static/icons/favicon-16.png         #   16×16 — <link rel=icon>
      priv/static/icons/favicon-32.png         #   32×32 — <link rel=icon>
      priv/static/icons/favicon-48.png         #   48×48 — legacy fallback
      priv/static/icons/apple-touch-icon.png   #  180×180 — iOS + macOS Add-to-Dock
      priv/static/icons/icon-192.png           #  192×192 — PWA manifest
      priv/static/icons/icon-512.png           #  512×512 — PWA manifest
      priv/static/icons/icon-1024.png          # 1024×1024 — macOS dock hi-res
      priv/static/icons/icon-512-maskable.png  #  512×512 — Android adaptive

  Re-run after editing `priv/static/branding/gbrain-mark-g.svg`.

  Requires `bun` and `rsvg-convert` on PATH.
  """

  use Mix.Task
  use Boundary, top_level?: true

  @shortdoc "Regenerates favicons + app icons from the g monogram"

  @impl Mix.Task
  def run(_args) do
    require_executable!("bun")
    require_executable!("rsvg-convert")

    ensure_node_modules!()

    Mix.shell().info("[gbrain.brand.icons] generating…")

    {output, status} =
      System.cmd("bun", ["icons.mjs"],
        cd: Path.expand("priv/brand"),
        stderr_to_stdout: true
      )

    Mix.shell().info(output)

    if status != 0 do
      Mix.raise("bun icons.mjs exited with #{status}")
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

  defp ensure_node_modules!() do
    if File.dir?("priv/brand/node_modules") do
      :ok
    else
      Mix.shell().info("[gbrain.brand.icons] installing bun deps…")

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
