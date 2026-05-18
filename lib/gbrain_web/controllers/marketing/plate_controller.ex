defmodule GBrainWeb.Marketing.PlateController do
  @moduledoc """
  Proxy + lazy-variant generator for press plates living in the
  shared Tigris bucket.

  All marketing references to a plate look like
  `/branding/plates/<ts>/<slug>/<variant>` where `<variant>` is one
  of `original.png`, `300x300.png`, `640x640.png`, `1024x1024.png`,
  or `1200x630.png`. The route proxies the corresponding bucket
  object; on a miss for a sized variant we fetch the original, run
  `Mogrify.resize_to_fill/2` to crop-fill the requested box,
  upload the result back to the bucket, and stream the bytes to
  the caller.

  ## Design choices

    * **Proxy, not redirect.** A 302 to a Tigris URL would add a
      round-trip and put a bucket hostname in every marketing
      response. Streaming through us keeps the public surface on
      gbrain.io/gbrain.lol.
    * **Block-and-serve on miss.** The user explicitly asked for
      this — first request to a new variant takes the resize hit,
      subsequent requests are bucket-cache-hits. Two requests
      racing the same miss may both run mogrify; last writer wins
      against an idempotent S3 PUT.
    * **`Cache-Control: immutable`.** Bucket keys carry the
      generation timestamp, so a given URL never changes contents.
      A year of browser cache + CDN absorption is the floor; we'd
      lengthen if browsers respected longer.
    * **Whitelisted sizes.** Without a fixed set, an attacker could
      ask for `99999x99999.png` and DoS the resize path. The list
      lives here, not in PlateStore, because it's a transport
      concern.
  """
  use GBrainWeb, :controller

  require Logger

  alias GBrain.Branding.{PlateStore, VariantCoalescer}

  # Variants we'll resize-on-miss. Match the literal filenames the
  # rest of the app uses in `<img src>` so the URL ↔ bucket-key
  # mapping is 1:1.
  @sized_variants %{
    "300x300.png" => {300, 300},
    "640x640.png" => {640, 640},
    "1024x1024.png" => {1024, 1024},
    "1200x630.png" => {1200, 630}
  }

  @original_variant "original.png"

  @cache_control_immutable "public, max-age=31536000, immutable"

  def show(conn, %{"ts" => ts, "slug" => slug, "variant" => variant}) do
    cond do
      not valid_ts?(ts) ->
        send_404(conn)

      not valid_slug?(slug) ->
        send_404(conn)

      variant == @original_variant ->
        serve_existing(conn, PlateStore.plate_key(ts, slug, variant))

      Map.has_key?(@sized_variants, variant) ->
        serve_variant(conn, ts, slug, variant)

      true ->
        send_404(conn)
    end
  end

  defp serve_variant(conn, ts, slug, variant) do
    variant_key = PlateStore.plate_key(ts, slug, variant)

    case PlateStore.get(variant_key) do
      {:ok, bytes} ->
        deliver(conn, bytes, "image/png")

      {:error, :not_found} ->
        generate_and_serve(conn, ts, slug, variant)

      {:error, reason} ->
        Logger.error("[PlateController] get variant failed: #{inspect(reason)}")
        send_502(conn)
    end
  end

  defp generate_and_serve(conn, ts, slug, variant) do
    variant_key = PlateStore.plate_key(ts, slug, variant)

    # Single-flight: two concurrent misses for the same variant_key
    # coalesce into one resize + one PUT; both responses serve the
    # same bytes. See VariantCoalescer for the semantics.
    result =
      VariantCoalescer.resolve(variant_key, fn ->
        produce_variant(ts, slug, variant, variant_key)
      end)

    case result do
      {:ok, bytes} -> deliver(conn, bytes, "image/png")
      {:error, :not_found} -> send_404(conn)
      {:error, reason} -> send_502_with_reason(conn, reason)
    end
  end

  defp produce_variant(ts, slug, variant, variant_key) do
    # Re-check the bucket inside the coalesced work in case a
    # sibling node finished a resize between our miss and our
    # turn at the work slot. Cheap (one HEAD) and saves a
    # redundant mogrify in the cross-node race.
    case PlateStore.get(variant_key) do
      {:ok, bytes} ->
        {:ok, bytes}

      {:error, :not_found} ->
        {width, height} = Map.fetch!(@sized_variants, variant)
        original_key = PlateStore.plate_key(ts, slug, @original_variant)

        with {:ok, original_bytes} <- PlateStore.get(original_key),
             {:ok, resized} <- resize(original_bytes, width, height),
             {:ok, _url} <-
               PlateStore.put(variant_key, resized,
                 content_type: "image/png",
                 cache_control: @cache_control_immutable
               ) do
          {:ok, resized}
        end

      err ->
        err
    end
  end

  defp serve_existing(conn, key) do
    case PlateStore.get(key) do
      {:ok, bytes} -> deliver(conn, bytes, "image/png")
      {:error, :not_found} -> send_404(conn)
      {:error, reason} -> send_502_with_reason(conn, reason)
    end
  end

  defp deliver(conn, bytes, content_type) do
    conn
    |> put_resp_header("cache-control", @cache_control_immutable)
    |> put_resp_content_type(content_type)
    |> send_resp(200, bytes)
  end

  defp resize(bytes, w, h) do
    tmp_dir = System.tmp_dir!()
    src = Path.join(tmp_dir, "plate-src-#{System.unique_integer([:positive])}.png")
    dst = Path.join(tmp_dir, "plate-dst-#{System.unique_integer([:positive])}.png")

    try do
      File.write!(src, bytes)

      Mogrify.open(src)
      |> Mogrify.resize_to_fill("#{w}x#{h}")
      |> Mogrify.save(path: dst)

      {:ok, File.read!(dst)}
    rescue
      e ->
        Logger.error("[PlateController] resize crashed: #{Exception.format(:error, e)}")
        {:error, {:resize_failed, e.__struct__}}
    after
      File.rm(src)
      File.rm(dst)
    end
  end

  # Permissible ts shape: ISO-8601 basic, optionally with .sss
  # fractional seconds. Same shape PlateStore.timestamp/0 produces.
  # Locked down because the value is concatenated into a bucket key
  # and a temp filename — anything looser than this risks a path
  # escape if the bucket-key conventions ever evolve.
  defp valid_ts?(ts) when is_binary(ts) do
    Regex.match?(~r/\A\d{8}T\d{6}(?:\.\d{1,6})?Z\z/, ts)
  end

  # Slugs follow `PlateStore.slugify/1`: lowercase alphanum + hyphen,
  # 1..60 chars, no leading/trailing hyphen.
  defp valid_slug?(slug) when is_binary(slug) do
    Regex.match?(~r/\A[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?\z/, slug)
  end

  defp send_404(conn), do: conn |> put_status(:not_found) |> text("not found")
  defp send_502(conn), do: conn |> put_status(:bad_gateway) |> text("upstream error")

  defp send_502_with_reason(conn, reason) do
    Logger.error("[PlateController] upstream error: #{inspect(reason)}")
    send_502(conn)
  end
end
