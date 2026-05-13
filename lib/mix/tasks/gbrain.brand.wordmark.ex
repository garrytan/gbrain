defmodule Mix.Tasks.Gbrain.Brand.Wordmark do
  @moduledoc """
  Regenerate the gbrain wordmark assets — flattened-path SVGs and
  rasterized PNGs — under `priv/static/branding/`.

      mix gbrain.brand.wordmark

  The actual glyph→path conversion lives in `priv/brand/wordmark.mjs`
  because variable-font shaping (the `opsz`/`SOFT`/`WONK` axes that
  drive Fraunces' outlines) needs HarfBuzz, and there is no Elixir
  binding for that. This task is the documented entrypoint: it
  ensures the source TTF is cached, that bun deps are installed, and
  hands off to bun.

  Outputs (committed):

      priv/static/branding/gbrain-wordmark.svg          # on paper
      priv/static/branding/gbrain-wordmark-light.svg    # on ink
      priv/static/branding/gbrain-wordmark.png          # 2400px
      priv/static/branding/gbrain-wordmark@1x.png       #  800px
      priv/static/branding/gbrain-wordmark-light.png    # 2400px

  Re-run after editing the typography rules in `assets/css/app.css`
  (the `.display` opsz/SOFT/WONK or letter-spacing) so the SVG paths
  stay in sync with the live site's headings.

  Requires `bun` and `rsvg-convert` on PATH.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [Req]

  @shortdoc "Regenerates the wordmark SVG/PNG assets"

  @font_url "https://github.com/google/fonts/raw/main/ofl/fraunces/Fraunces%5BSOFT%2CWONK%2Copsz%2Cwght%5D.ttf"
  @font_path "priv/brand/cache/Fraunces.ttf"

  @impl Mix.Task
  def run(_args) do
    require_executable!("bun")
    require_executable!("rsvg-convert")

    ensure_font!()
    ensure_node_modules!()

    Mix.shell().info("[gbrain.brand.wordmark] generating…")

    {output, status} =
      System.cmd("bun", ["wordmark.mjs"],
        cd: Path.expand("priv/brand"),
        stderr_to_stdout: true
      )

    Mix.shell().info(output)

    if status != 0 do
      Mix.raise("bun wordmark.mjs exited with #{status}")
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

  defp ensure_font!() do
    if File.exists?(@font_path) do
      :ok
    else
      Mix.shell().info("[gbrain.brand.wordmark] caching Fraunces.ttf…")
      File.mkdir_p!(Path.dirname(@font_path))
      Mix.Task.run("app.config")
      Application.ensure_all_started(:req)

      case Req.get(@font_url, decode_body: false, redirect: true) do
        {:ok, %{status: 200, body: body}} ->
          File.write!(@font_path, body)

        {:ok, %{status: status}} ->
          Mix.raise("font download returned HTTP #{status} from #{@font_url}")

        {:error, reason} ->
          Mix.raise("font download failed: #{inspect(reason)}")
      end
    end
  end

  defp ensure_node_modules!() do
    if File.dir?("priv/brand/node_modules") do
      :ok
    else
      Mix.shell().info("[gbrain.brand.wordmark] installing bun deps…")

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
