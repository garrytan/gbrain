defmodule GBrain.Branding.Plate do
  @moduledoc """
  In-memory shape of a single press plate.

  A plate is one generated illustration plus everything we know about
  how to render it: the source PNG (in `original_path` on the bucket),
  the metadata that drove its creation, and the proxy URL the rest of
  the app uses to actually render it.

  Hydrated from a `meta.json` blob stored next to the original under
  `plates/<ts>/<slug>/meta.json`. See `from_meta/1` for the shape.
  """

  alias GBrain.Branding.PlateStore

  @enforce_keys [:ts, :slug]
  defstruct [
    :ts,
    :slug,
    :subject,
    :preamble,
    :model,
    :size,
    :quality,
    :ink,
    :format,
    :sha256,
    :bytes,
    :width,
    :height,
    :created_at,
    :original_filename,
    :meta
  ]

  @type t :: %__MODULE__{
          ts: String.t(),
          slug: String.t(),
          subject: String.t() | nil,
          preamble: String.t() | nil,
          model: String.t() | nil,
          size: String.t() | nil,
          quality: String.t() | nil,
          ink: String.t() | nil,
          format: String.t() | nil,
          sha256: String.t() | nil,
          bytes: integer() | nil,
          width: integer() | nil,
          height: integer() | nil,
          created_at: String.t() | nil,
          original_filename: String.t() | nil,
          meta: map()
        }

  @doc """
  Build a `Plate` from a decoded `meta.json` map. `ts` and `slug` are
  the load-bearing identifiers — every other field is best-effort.
  """
  @spec from_meta(map()) :: t() | nil
  def from_meta(%{} = meta) do
    case {meta["ts"], meta["slug"]} do
      {ts, slug} when is_binary(ts) and is_binary(slug) and ts != "" and slug != "" ->
        %__MODULE__{
          ts: ts,
          slug: slug,
          subject: meta["subject"],
          preamble: meta["preamble"],
          model: meta["model"],
          size: meta["size"],
          quality: meta["quality"],
          ink: meta["ink"],
          format: meta["format"] || "image/png",
          sha256: meta["sha256"],
          bytes: meta["bytes"],
          width: meta["width"],
          height: meta["height"],
          created_at: meta["created_at"],
          original_filename: meta["original_filename"] || "original.png",
          meta: meta
        }

      _ ->
        nil
    end
  end

  @doc """
  Build a fresh `meta.json` payload for a newly-generated image.

  Caller passes the `GBrain.Branding.ImageGenerator.generate/2` result
  plus a chosen slug and timestamp; this returns the map ready to be
  `Jason.encode!`'d and uploaded next to `original.png`.
  """
  @spec build_meta(map(), String.t(), String.t()) :: map()
  def build_meta(image, ts, slug)
      when is_map(image) and is_binary(ts) and is_binary(slug) do
    sha256 =
      :crypto.hash(:sha256, image.bytes)
      |> Base.encode16(case: :lower)

    %{
      "ts" => ts,
      "slug" => slug,
      "subject" => image.subject,
      "preamble" => image.preamble,
      "model" => image.model,
      "size" => image.size,
      "quality" => image.quality,
      "ink" => image.ink && to_string(image.ink),
      "format" => image.mime,
      "sha256" => sha256,
      "bytes" => byte_size(image.bytes),
      "created_at" => DateTime.utc_now() |> DateTime.to_iso8601(),
      "original_filename" => "original.png"
    }
  end

  @doc """
  Proxy URL for this plate's original (uncropped, full-res) variant.

      proxy_path(plate)
      # => "/branding/plates/20260518T013045123Z/a-kraken/original.png"
  """
  @spec proxy_path(t(), String.t()) :: String.t()
  def proxy_path(%__MODULE__{ts: ts, slug: slug}, variant \\ "original.png") do
    "/branding/plates/#{ts}/#{slug}/#{variant}"
  end

  @doc "Bucket key for this plate's `meta.json`."
  @spec meta_key(t()) :: String.t()
  def meta_key(%__MODULE__{ts: ts, slug: slug}),
    do: PlateStore.plate_key(ts, slug, "meta.json")

  @doc "Bucket key for this plate's `original.png`."
  @spec original_key(t()) :: String.t()
  def original_key(%__MODULE__{ts: ts, slug: slug, original_filename: filename}),
    do: PlateStore.plate_key(ts, slug, filename || "original.png")

  @doc "Bucket key for one variant filename (e.g. `\"300x300.png\"`)."
  @spec variant_key(t(), String.t()) :: String.t()
  def variant_key(%__MODULE__{ts: ts, slug: slug}, variant) when is_binary(variant),
    do: PlateStore.plate_key(ts, slug, variant)
end
