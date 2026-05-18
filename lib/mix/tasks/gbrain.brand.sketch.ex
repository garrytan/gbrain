defmodule Mix.Tasks.Gbrain.Brand.Sketch do
  @moduledoc """
  Generate one brand sketch via OpenAI gpt-image-1 and write the PNG
  to disk. Intended to be called from a skill or a small parallel
  pipeline; not interactive.

      mix gbrain.brand.sketch \\
        --subject "A gentleman explorer on a penny-farthing crossing an unknown continent" \\
        --out priv/static/branding/plans/explorer.png

  ## Required flags

    * `--subject <STRING>` — the subject prompt fed to the workshop's
      style preamble. Use plain prose; the engraving / Wes Anderson
      / brightness rules come from
      `GBrain.Branding.ImageGenerator.default_preamble/0`.

    * `--out <PATH>` — file path to write the PNG to. Parent
      directory is created if it doesn't exist. Any existing file is
      overwritten.

  ## Optional flags

    * `--size <KEY>` — one of:
        - `square` (1024×1024)
        - `landscape` (1536×1024) — default
        - `portrait` (1024×1536)
        - or a raw `WxH` matching one of the above (e.g. `1024x1024`)

    * `--ink <dark|light>` — `dark` (default) renders warm ink for
      cream pages; `light` renders pale strokes for placement on
      dark slide backgrounds.

    * `--preamble-file <PATH>` — read a custom style preamble from
      disk instead of the bundled default. Use this when iterating
      on the preamble without rebuilding the app.

  ## Parallel use

  Each invocation is one OpenAI request (20-90s). Three parallel
  renders is three shells running this task at once:

      mix gbrain.brand.sketch --subject "..." --out a.png &
      mix gbrain.brand.sketch --subject "..." --out b.png &
      mix gbrain.brand.sketch --subject "..." --out c.png &
      wait

  Exit code is `0` on success, `1` on any error. Errors print to
  stderr with the reason; the on-success line prints to stdout with
  the absolute path of the written file so a caller can pipe it.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Generate a single brand sketch PNG"

  @valid_inks ["dark", "light"]

  @size_aliases %{
    "square" => "1024x1024",
    "landscape" => "1536x1024",
    "portrait" => "1024x1536"
  }

  @valid_sizes Map.values(@size_aliases)

  @valid_qualities ~w(low medium high auto)

  @switches [
    subject: :string,
    out: :string,
    size: :string,
    ink: :string,
    quality: :string,
    preamble_file: :string
  ]

  @impl true
  def run(argv) do
    {opts, _argv, invalid} = OptionParser.parse(argv, strict: @switches)

    if invalid != [] do
      die("Unknown flags: #{inspect(invalid)}")
    end

    subject = Keyword.get(opts, :subject) || die("--subject is required")
    out = Keyword.get(opts, :out) || die("--out is required")

    size = opts |> Keyword.get(:size, "landscape") |> normalize_size!()
    ink = opts |> Keyword.get(:ink, "dark") |> normalize_ink!()
    quality = opts |> Keyword.get(:quality, "high") |> normalize_quality!()
    preamble = opts |> Keyword.get(:preamble_file) |> load_preamble!()

    Mix.Task.run("app.start")

    info("subject  #{subject}")
    info("size     #{size}")
    info("ink      #{ink}")
    info("quality  #{quality}")
    info("out      #{out}")
    info("generating (gpt-image-1; varies by quality, up to 90s) …")

    gen_opts = [size: size, ink: ink, quality: quality]
    gen_opts = if preamble, do: Keyword.put(gen_opts, :preamble, preamble), else: gen_opts

    case GBrain.Branding.ImageGenerator.generate(subject, gen_opts) do
      {:ok, image} ->
        write!(out, image)
        upload_to_bucket(image)

      {:error, reason} ->
        die("generate failed: #{inspect(reason)}")
    end
  end

  # Best-effort upload to the shared press-plates bucket. Skipped
  # silently when tigris config is missing (CI, sandboxed envs);
  # logged on failure but doesn't fail the task — the local --out
  # file is already on disk by the time we get here.
  defp upload_to_bucket(image) do
    case Application.get_env(:gbrain, :tigris, [])[:bucket] do
      bucket when is_binary(bucket) and bucket != "" ->
        ts = GBrain.Branding.PlateStore.timestamp()
        slug = GBrain.Branding.PlateStore.slugify(image.subject)
        orig_key = GBrain.Branding.PlateStore.plate_key(ts, slug, "original.png")
        meta_key = GBrain.Branding.PlateStore.plate_key(ts, slug, "meta.json")
        meta = GBrain.Branding.Plate.build_meta(image, ts, slug)

        with {:ok, _} <-
               GBrain.Branding.PlateStore.put(orig_key, image.bytes,
                 content_type: image.mime,
                 cache_control: "public, max-age=31536000, immutable"
               ),
             {:ok, _} <-
               GBrain.Branding.PlateStore.put(meta_key, Jason.encode!(meta),
                 content_type: "application/json"
               ) do
          info("bucket   /branding/plates/#{ts}/#{slug}/original.png")
        else
          {:error, reason} ->
            info(
              "bucket upload failed (#{inspect(reason)}); local file written, plate not in gallery"
            )
        end

      _ ->
        info("bucket   skipped (no tigris config)")
    end
  end

  defp normalize_size!(value) do
    cond do
      Map.has_key?(@size_aliases, value) ->
        Map.fetch!(@size_aliases, value)

      value in @valid_sizes ->
        value

      true ->
        die(
          "--size must be one of: square, landscape, portrait (or #{Enum.join(@valid_sizes, ", ")})"
        )
    end
  end

  defp normalize_ink!(value) when value in @valid_inks, do: String.to_existing_atom(value)
  defp normalize_ink!(_), do: die("--ink must be dark or light")

  defp normalize_quality!(value) when value in @valid_qualities, do: value
  defp normalize_quality!(_), do: die("--quality must be one of: low, medium, high, auto")

  defp load_preamble!(nil), do: nil

  defp load_preamble!(path) do
    case File.read(path) do
      {:ok, contents} -> contents
      {:error, reason} -> die("couldn't read preamble file #{path}: #{inspect(reason)}")
    end
  end

  defp write!(out, image) do
    out |> Path.dirname() |> File.mkdir_p!()
    File.write!(out, image.bytes)
    info("done in #{div(image.took_ms, 1000)}s · #{byte_size(image.bytes)} bytes")
    IO.puts(Path.expand(out))
  end

  defp info(msg), do: Mix.shell().info("[brand.sketch] " <> msg)

  defp die(msg) do
    Mix.shell().error("[brand.sketch] " <> msg)
    System.halt(1)
  end
end
