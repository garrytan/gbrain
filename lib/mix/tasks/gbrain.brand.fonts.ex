defmodule Mix.Tasks.Gbrain.Brand.Fonts do
  @moduledoc """
  Fetch self-hosted WOFF2s from Google Fonts and write the matching
  `@font-face` block.

      mix gbrain.brand.fonts

  Outputs (committed):

      priv/static/fonts/<family>-<style>-<subset>.woff2
      assets/css/_fonts.css       # @import'd by app.css

  Lightning CSS inlines `_fonts.css` into the bundled stylesheet at
  asset-build time — the `@font-face` declarations ship in the same
  payload as the rest of the styles, so the browser doesn't need a
  second request to discover them. Two `<link rel="preload">` tags
  in `root.html.heex` warm the cache for the regular faces used in
  the first paint.

  Re-run when the family list or subset list changes. The font files
  are versioned, but their on-disk names are stable — diffs stay
  legible across regenerations.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [Req]

  @shortdoc "Fetches self-hosted WOFF2s + writes @font-face block"

  @css_url "https://fonts.googleapis.com/css2" <>
             "?family=Fraunces:ital,opsz,wght,SOFT,WONK" <>
             "@0,9..144,300..900,0..100,0..1;1,9..144,300..900,0..100,0..1" <>
             "&family=Instrument+Sans:ital,wght@0,400..700;1,400..700" <>
             "&display=swap"

  # Google's API serves WOFF2 only to UAs it recognizes as supporting
  # WOFF2. A bare elixir-style UA gets TTF (much larger) instead.
  @ua "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " <>
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

  # Subsets we ship. Latin is non-negotiable; latin-ext covers the
  # diacritics common in EU names and place-names. Everything else
  # (vietnamese, cyrillic, …) is dropped — none of our copy or
  # expected user content needs it.
  @keep_subsets MapSet.new(["latin", "latin-ext"])

  @fonts_dir "priv/static/fonts"
  @css_out "assets/css/_fonts.css"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.config")
    Application.ensure_all_started(:req)

    File.mkdir_p!(@fonts_dir)

    Mix.shell().info("[gbrain.brand.fonts] fetching index from Google Fonts…")
    css = fetch!(@css_url)

    blocks = parse_blocks(css)

    rewritten =
      for {subset, block} <- blocks, MapSet.member?(@keep_subsets, subset) do
        rewrite_block(subset, block)
      end

    output =
      "/* Self-hosted fonts. Regenerate with: mix gbrain.brand.fonts */\n\n" <>
        Enum.join(rewritten, "\n\n") <> "\n"

    File.write!(@css_out, output)
    Mix.shell().info("[gbrain.brand.fonts] wrote #{@css_out}")
  end

  defp fetch!(url) do
    case Req.get(url, decode_body: false, redirect: true, headers: [{"user-agent", @ua}]) do
      {:ok, %{status: 200, body: body}} -> body
      {:ok, %{status: status}} -> Mix.raise("HTTP #{status} from #{url}")
      {:error, reason} -> Mix.raise("fetch failed: #{inspect(reason)}")
    end
  end

  # Returns [{subset, block}, …] in document order.
  defp parse_blocks(css) do
    Regex.scan(~r"/\*\s*([\w-]+)\s*\*/\s*(@font-face\s*\{[^}]+\})", css)
    |> Enum.map(fn [_full, subset, block] -> {String.trim(subset), String.trim(block)} end)
  end

  defp rewrite_block(subset, block) do
    [_, family] = Regex.run(~r/font-family:\s*'([^']+)'/, block)
    [_, style] = Regex.run(~r/font-style:\s*(\w+)/, block)
    [_, remote_url] = Regex.run(~r/url\(([^)]+)\)/, block)

    local_name = "#{slug(family)}-#{style}-#{subset}.woff2"
    local_path = Path.join(@fonts_dir, local_name)

    if File.exists?(local_path) do
      Mix.shell().info("  cached   #{local_name}")
    else
      Mix.shell().info("  fetching #{local_name}")
      File.write!(local_path, fetch!(remote_url))
    end

    rewritten = String.replace(block, "url(#{remote_url})", "url('/fonts/#{local_name}')")
    "/* #{subset} */\n#{rewritten}"
  end

  defp slug(family), do: family |> String.downcase() |> String.replace(" ", "-")
end
