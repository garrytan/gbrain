defmodule GBrainWeb.Marketing.PlateController do
  @moduledoc """
  Proxy + lazy-variant generator for press plates living in the
  shared Tigris bucket.

  All references to a plate look like
  `/branding/plates/<ts>/<slug>/<variant>` where `<variant>` is one of:

    * `original.png` — what the workshop generated, untouched.
    * `0.25x.png` / `0.5x.png` / `0.75x.png` / `1x.png` — proportional
      scale of the original. No crop, no fit, no aspect coercion. The
      bytes are smaller versions of the same image.

  Aspect ratio is set at creation time — see
  `GBrain.Branding.ImageGenerator` and the workshop UI. The proxy never
  changes the shape of an image after the fact.

  ## Design choices

    * **Proxy, not redirect.** A 302 to a Tigris URL would add a
      round-trip and put a bucket hostname in every marketing
      response. Streaming through us keeps the public surface on
      gbrain.io/gbrain.lol.
    * **Block-and-serve on miss.** First request for a new variant
      takes the resize hit; subsequent requests hit the bucket.
      `GBrain.Branding.VariantCoalescer` deduplicates concurrent
      misses to the same key so we don't run mogrify twice.
    * **`Cache-Control: immutable`.** Bucket keys carry the
      generation timestamp + a fixed scale factor; a given URL never
      changes contents.
    * **Whitelisted scales.** A free-form `?scale=` would let an
      attacker ask for `999x` and DoS the resize path. Four steps,
      bounded above by the original (≤ 1536×1024 from OpenAI).
    * **Scale only, no crop.** The previous incarnation accepted
      `WxH.png` variants and crop-filled to match — that's the
      "stupid-ass cropping problem". Removed entirely. If you want
      a different aspect, generate a new plate at that aspect.
  """
  use GBrainWeb, :controller

  require Logger

  alias GBrain.Branding.{PlateStore, VariantCoalescer}

  # Variant filename → scale factor. Both `1x.png` and `1.0x.png`
  # alias to identity so the URL can be written either way.
  @scale_variants %{
    "0.25x.png" => 0.25,
    "0.5x.png" => 0.5,
    "0.75x.png" => 0.75,
    "1x.png" => 1.0,
    "1.0x.png" => 1.0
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

      Map.has_key?(@scale_variants, variant) ->
        serve_scaled(conn, ts, slug, variant, Map.fetch!(@scale_variants, variant))

      true ->
        send_404(conn)
    end
  end

  # 1x is a no-op resize — just serve the original bytes. Keeps the
  # bucket from accumulating identical copies under different names.
  defp serve_scaled(conn, ts, slug, _variant, 1.0) do
    serve_existing(conn, PlateStore.plate_key(ts, slug, @original_variant))
  end

  defp serve_scaled(conn, ts, slug, variant, scale) do
    variant_key = PlateStore.plate_key(ts, slug, variant)

    case PlateStore.get(variant_key) do
      {:ok, bytes} ->
        deliver(conn, bytes, "image/png")

      {:error, :not_found} ->
        generate_and_serve(conn, ts, slug, variant, scale)

      {:error, reason} ->
        Logger.error("[PlateController] get variant failed: #{inspect(reason)}")
        send_502(conn)
    end
  end

  defp generate_and_serve(conn, ts, slug, variant, scale) do
    variant_key = PlateStore.plate_key(ts, slug, variant)

    # Single-flight: two concurrent misses for the same variant_key
    # coalesce into one resize + one PUT; both responses serve the
    # same bytes. See VariantCoalescer for the semantics.
    result =
      VariantCoalescer.resolve(variant_key, fn ->
        produce_variant(ts, slug, scale, variant_key)
      end)

    case result do
      {:ok, bytes} -> deliver(conn, bytes, "image/png")
      {:error, :not_found} -> send_404(conn)
      {:error, reason} -> send_502_with_reason(conn, reason)
    end
  end

  defp produce_variant(ts, slug, scale, variant_key) do
    # Re-check the bucket inside the coalesced work in case a
    # sibling node finished a resize between our miss and our
    # turn at the work slot. Cheap (one GET) and saves a
    # redundant mogrify in the cross-node race.
    case PlateStore.get(variant_key) do
      {:ok, bytes} ->
        {:ok, bytes}

      {:error, :not_found} ->
        original_key = PlateStore.plate_key(ts, slug, @original_variant)

        with {:ok, original_bytes} <- PlateStore.get(original_key),
             {:ok, resized} <- scale_resize(original_bytes, scale),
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

  # Proportional scale by `scale`. Reads the original's actual
  # dimensions via `Mogrify.identify/1` rather than trusting
  # meta.json — keeps the resize path self-contained and works on
  # plates whose meta got out of sync.
  defp scale_resize(bytes, scale) when is_float(scale) and scale > 0 and scale < 1 do
    tmp_dir = System.tmp_dir!()
    src = Path.join(tmp_dir, "plate-src-#{System.unique_integer([:positive])}.png")
    dst = Path.join(tmp_dir, "plate-dst-#{System.unique_integer([:positive])}.png")

    try do
      File.write!(src, bytes)
      %{width: w_str, height: h_str} = Mogrify.identify(src)
      w = parse_dim!(w_str)
      h = parse_dim!(h_str)
      new_w = max(1, round(w * scale))
      new_h = max(1, round(h * scale))

      Mogrify.open(src)
      |> Mogrify.resize("#{new_w}x#{new_h}")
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

  defp parse_dim!(n) when is_integer(n), do: n
  defp parse_dim!(s) when is_binary(s), do: String.to_integer(s)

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
