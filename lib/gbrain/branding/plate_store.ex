defmodule GBrain.Branding.PlateStore do
  @moduledoc """
  Object-store wrapper for press plates — brand sketches + operator-
  generated artifacts kept in the shared Tigris bucket.

  One bucket across dev / staging / production. A sketch produced in
  dev can be referenced from the production marketing site without a
  priv/static promote step. The credentials are bucket-scoped — they
  don't carry Fly-org permission.

  ## Layout

      plates/<ts>/<slug>/original.png    # write-once
      plates/<ts>/<slug>/meta.json       # write-once
      plates/<ts>/<slug>/<W>x<H>.png     # lazy variants, written by proxy
      _archived/<ts>/<slug>/…            # soft-deleted (copy + delete pair)

  `<ts>` is ISO-8601 basic format with millisecond precision —
  `20260518T013045123Z`. URL-safe, lexicographically sortable, human-
  readable enough. `<slug>` is kebab-cased text derived from the
  sketch subject (see `slugify/1`).

  ## HTTP

  Driven by `Req` + `ReqS3` so the entire HTTP stack stays on the same
  client tests already fake out via `:plug`. The bucket is configured
  in `runtime.exs` under `:gbrain, :tigris`; tests can override per-
  call by passing `req_options: [plug: fake]` to any function that
  takes opts.

  ## Boundary

  This module lives inside the top-level `GBrain` boundary alongside
  `Branding.ImageGenerator`. The web layer reaches it through
  `GBrain.Branding.*` only.
  """

  alias GBrain.Branding.Plate

  @doc """
  Upload bytes to `key`. Returns the public S3 URL on success.

  ## Options

    * `:content_type` — MIME, defaults to `"application/octet-stream"`.
    * `:cache_control` — value for `Cache-Control` response header.
    * `:metadata` — map of string→string user metadata (sent as
      `x-amz-meta-*` headers).
    * `:req_options` — extra options merged into the Req request.
  """
  @spec put(String.t(), binary(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def put(key, body, opts \\ []) when is_binary(key) and is_binary(body) do
    content_type = Keyword.get(opts, :content_type, "application/octet-stream")
    cache_control = Keyword.get(opts, :cache_control)
    metadata = Keyword.get(opts, :metadata, %{})

    headers =
      [{"content-type", content_type}]
      |> maybe_put_header("cache-control", cache_control)
      |> Kernel.++(Enum.map(metadata, fn {k, v} -> {"x-amz-meta-#{k}", to_string(v)} end))

    case request(:put, key, [body: body, headers: headers], opts) do
      {:ok, %Req.Response{status: status}} when status in 200..299 ->
        {:ok, object_url(key)}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  @doc """
  Download bytes at `key`. Returns the raw body or `{:error, :not_found}`
  for 404.
  """
  @spec get(String.t(), keyword()) :: {:ok, binary()} | {:error, term()}
  def get(key, opts \\ []) when is_binary(key) do
    case request(:get, key, [], opts) do
      {:ok, %Req.Response{status: 200, body: body}} when is_binary(body) ->
        {:ok, body}

      {:ok, %Req.Response{status: 404}} ->
        {:error, :not_found}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  @doc """
  Cheap existence check. Returns `{:ok, %{size, content_type,
  last_modified, etag}}` on hit, `{:error, :not_found}` on miss.
  """
  @spec head(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def head(key, opts \\ []) when is_binary(key) do
    case request(:head, key, [], opts) do
      {:ok, %Req.Response{status: 200, headers: headers}} ->
        {:ok, summarize_headers(headers)}

      {:ok, %Req.Response{status: 404}} ->
        {:error, :not_found}

      {:ok, %Req.Response{status: status}} ->
        {:error, {:http_error, status, nil}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  @doc "True iff the object exists."
  @spec exists?(String.t(), keyword()) :: boolean()
  def exists?(key, opts \\ []) do
    case head(key, opts) do
      {:ok, _} -> true
      _ -> false
    end
  end

  @doc """
  List objects under `prefix`. Returns a list of maps:

      [%{key: "plates/…/original.png", size: 12345, last_modified: ~U[…]}]

  Tigris/S3 returns these in ascending lexicographical order. Callers
  that want newest-first should reverse client-side.

  ## Options

    * `:max_keys` — page size (default 1000, S3 max).
    * `:delimiter` — group keys at a delimiter (e.g. `"/"` to fetch
      only top-level "directories"). Surface common-prefixes in
      `{:ok, %{keys: [...], prefixes: [...]}}`.
  """
  @spec list(String.t(), keyword()) :: {:ok, [map()] | map()} | {:error, term()}
  def list(prefix, opts \\ []) when is_binary(prefix) do
    max_keys = Keyword.get(opts, :max_keys, 1000)
    delimiter = Keyword.get(opts, :delimiter)

    params =
      [{"list-type", "2"}, {"prefix", prefix}, {"max-keys", Integer.to_string(max_keys)}]
      |> then(fn ps -> if delimiter, do: ps ++ [{"delimiter", delimiter}], else: ps end)

    case request(:get, "", [params: params], opts) do
      {:ok, %Req.Response{status: 200, body: %{} = body}} ->
        {:ok, parse_list(body, delimiter: delimiter)}

      {:ok, %Req.Response{status: 200, body: xml}} when is_binary(xml) ->
        {:ok, parse_list(ReqS3.XML.parse_s3(xml), delimiter: delimiter)}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  @doc "DELETE an object. 204 and 404 both return `:ok`."
  @spec delete(String.t(), keyword()) :: :ok | {:error, term()}
  def delete(key, opts \\ []) when is_binary(key) do
    case request(:delete, key, [], opts) do
      {:ok, %Req.Response{status: status}} when status in [200, 204, 404] ->
        :ok

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  @doc """
  Server-side COPY from `src_key` to `dst_key` within the same bucket.
  Used by soft-delete to move a plate prefix to `_archived/`.
  """
  @spec copy(String.t(), String.t(), keyword()) :: :ok | {:error, term()}
  def copy(src_key, dst_key, opts \\ []) when is_binary(src_key) and is_binary(dst_key) do
    bucket = config!(:bucket)
    headers = [{"x-amz-copy-source", "/" <> bucket <> "/" <> src_key}]

    case request(:put, dst_key, [headers: headers], opts) do
      {:ok, %Req.Response{status: status}} when status in 200..299 ->
        :ok

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:http_error, status, body}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  # ── Plate-specific helpers ──────────────────────────────────────

  @doc """
  Build the bucket key for a plate artifact.

      plate_key("20260518T013045123Z", "a-kraken", "original.png")
      # => "plates/20260518T013045123Z/a-kraken/original.png"
  """
  @spec plate_key(String.t(), String.t(), String.t()) :: String.t()
  def plate_key(ts, slug, filename)
      when is_binary(ts) and is_binary(slug) and is_binary(filename) do
    Path.join(["plates", ts, slug, filename])
  end

  @doc "Build the archived key prefix for a soft-deleted plate."
  @spec archived_key(String.t(), String.t(), String.t()) :: String.t()
  def archived_key(ts, slug, filename) do
    Path.join(["_archived", ts, slug, filename])
  end

  @doc """
  Fresh ISO-8601 basic UTC timestamp with millisecond precision.

      timestamp()
      # => "20260518T013045123Z"
  """
  @spec timestamp() :: String.t()
  def timestamp do
    DateTime.utc_now()
    |> DateTime.truncate(:millisecond)
    |> DateTime.to_iso8601(:basic)
  end

  @doc """
  Lowercase, hyphenated slug derived from a free-text subject. Caps at
  60 chars so even verbose subjects produce manageable URLs. Empty or
  unrenderable input falls back to `"plate"` so callers always get a
  non-empty slug.
  """
  @spec slugify(String.t()) :: String.t()
  def slugify(text) when is_binary(text) do
    text
    |> String.downcase()
    |> String.replace(~r/[^a-z0-9]+/, "-")
    |> String.trim("-")
    |> String.slice(0, 60)
    |> String.trim("-")
    |> case do
      "" -> "plate"
      slug -> slug
    end
  end

  @doc """
  List plates newest-first. Returns a list of `Plate` structs hydrated
  from `meta.json` for each top-level `<ts>/<slug>/` prefix found.

  Walks `plates/` with `delimiter: "/"` (so we just enumerate timestamp
  prefixes), then fans out one level deeper per timestamp. The cost is
  small as long as we don't accumulate tens of thousands of plates,
  which we won't.
  """
  @spec list_plates(keyword()) :: {:ok, [Plate.t()]} | {:error, term()}
  def list_plates(opts \\ []) do
    limit = Keyword.get(opts, :limit, 100)

    with {:ok, ts_index} <- list("plates/", delimiter: "/"),
         ts_prefixes <- ts_index |> Map.get(:prefixes, []) |> Enum.sort(:desc),
         {:ok, plates} <- gather_plates(ts_prefixes, limit, opts) do
      {:ok, plates}
    end
  end

  defp gather_plates(ts_prefixes, limit, opts) do
    Enum.reduce_while(ts_prefixes, {:ok, []}, fn ts_prefix, {:ok, acc} ->
      if length(acc) >= limit do
        {:halt, {:ok, acc}}
      else
        case list(ts_prefix, delimiter: "/") do
          {:ok, %{prefixes: slug_prefixes}} ->
            new =
              slug_prefixes
              |> Enum.sort(:desc)
              |> Enum.map(&hydrate_plate(&1, opts))
              |> Enum.reject(&is_nil/1)

            {:cont, {:ok, acc ++ Enum.take(new, limit - length(acc))}}

          {:error, reason} ->
            {:halt, {:error, reason}}
        end
      end
    end)
  end

  defp hydrate_plate(prefix, opts) do
    meta_key = prefix <> "meta.json"

    case get(meta_key, opts) do
      {:ok, body} ->
        case Jason.decode(body) do
          {:ok, meta} -> Plate.from_meta(meta)
          _ -> nil
        end

      _ ->
        nil
    end
  end

  # ── Lower-level Req plumbing ────────────────────────────────────

  defp request(method, key, extra, opts) do
    bucket = config!(:bucket)
    endpoint = config!(:endpoint_url)
    access_key_id = config!(:access_key_id)
    secret_access_key = config!(:secret_access_key)
    region = config!(:region)

    base_opts =
      [
        method: method,
        url: "s3://" <> bucket <> "/" <> key,
        aws_endpoint_url_s3: endpoint,
        aws_sigv4: [
          access_key_id: access_key_id,
          secret_access_key: secret_access_key,
          region: region,
          service: :s3
        ],
        # Keep response bodies as raw bytes. Without this, Req auto-
        # decodes `application/json` (meta.json) into a map and
        # `application/xml` into… whatever — both of which violate the
        # "objects are bytes" contract this store exposes. The list
        # path re-parses XML manually below.
        decode_body: false,
        retry: false
      ]
      |> Keyword.merge(extra)
      |> Keyword.merge(Keyword.get(opts, :req_options, []))

    Req.new()
    |> ReqS3.attach()
    |> Req.request(base_opts)
  end

  defp config!(key) do
    case Application.get_env(:gbrain, :tigris, [])[key] do
      val when is_binary(val) and val != "" -> val
      _ -> raise "tigris config missing #{inspect(key)}"
    end
  end

  defp object_url(key) do
    bucket = config!(:bucket)
    endpoint = config!(:endpoint_url)
    endpoint <> "/" <> bucket <> "/" <> key
  end

  defp maybe_put_header(headers, _name, nil), do: headers
  defp maybe_put_header(headers, name, value), do: headers ++ [{name, to_string(value)}]

  defp summarize_headers(headers) do
    h = normalize_headers(headers)

    %{
      size: h["content-length"] |> maybe_parse_int(),
      content_type: h["content-type"],
      last_modified: h["last-modified"],
      etag: h["etag"]
    }
  end

  defp normalize_headers(headers) when is_list(headers) do
    Enum.into(headers, %{}, fn
      {k, v} when is_binary(v) -> {String.downcase(k), v}
      {k, [v | _]} -> {String.downcase(k), v}
      {k, v} -> {String.downcase(k), v}
    end)
  end

  defp normalize_headers(%{} = headers) do
    Enum.into(headers, %{}, fn
      {k, [v | _]} -> {String.downcase(k), v}
      {k, v} -> {String.downcase(k), v}
    end)
  end

  defp maybe_parse_int(nil), do: nil

  defp maybe_parse_int(s) when is_binary(s) do
    case Integer.parse(s) do
      {n, _} -> n
      :error -> nil
    end
  end

  defp parse_list(%{"ListBucketResult" => result}, opts) do
    parse_list(result, opts)
  end

  defp parse_list(result, opts) when is_map(result) do
    keys =
      result
      |> Map.get("Contents", [])
      |> List.wrap()
      |> Enum.map(fn entry ->
        %{
          key: entry["Key"],
          size: maybe_parse_int(entry["Size"]),
          last_modified: entry["LastModified"],
          etag: entry["ETag"]
        }
      end)

    prefixes =
      result
      |> Map.get("CommonPrefixes", [])
      |> List.wrap()
      |> Enum.map(& &1["Prefix"])

    case Keyword.get(opts, :delimiter) do
      nil -> keys
      _ -> %{keys: keys, prefixes: prefixes}
    end
  end

  defp parse_list(_, _), do: []
end
