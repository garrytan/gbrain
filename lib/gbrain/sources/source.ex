defmodule GBrain.Sources.Source do
  @moduledoc """
  A loaded source-catalog entry. Built at compile time by
  `GBrain.Sources.Catalog` from `priv/sources/<id>/source.md`.

  This is a plain map struct, not an Ecto schema — sources live on
  disk, not in the database.
  """

  @enforce_keys [:id, :jurisdiction, :body, :region, :adapter, :adapter_config]
  defstruct [
    :id,
    :jurisdiction,
    :body,
    :region,
    :portal_url,
    :adapter,
    :adapter_config,
    :body_md,
    :body_html,
    :source_path
  ]

  @type t :: %__MODULE__{
          id: String.t(),
          jurisdiction: String.t(),
          body: String.t(),
          region: String.t(),
          portal_url: String.t() | nil,
          adapter: atom(),
          adapter_config: map(),
          body_md: String.t(),
          body_html: String.t(),
          source_path: Path.t()
        }
end
