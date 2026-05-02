defmodule GBrain.Sources.Loader do
  @moduledoc """
  Parses a `priv/sources/<id>/source.md` file into a
  `GBrain.Sources.Source` struct used by `GBrain.Sources.Catalog`.

  ## Frontmatter shape

      ---
      jurisdiction: "San Francisco, CA"
      body: "Board of Supervisors"
      region: bay-area
      portal_url: "https://sfgov.legistar.com"

      adapter: legistar
      adapter_config:
        client: "sfgov"
        body_id: 1
        timezone: "America/Los_Angeles"
      ---

      # Markdown body — what this body does, when it meets, why it
      # matters. Used in the picker UI as the "what is this?" copy.

  Top-level fields humans + the picker UI consume; `adapter` +
  `adapter_config` together name a `GBrain.Sources.Adapter`
  implementation and the per-source parameters it needs.
  """

  alias GBrain.Sources.Source

  @spec parse!(Path.t()) :: Source.t()
  def parse!(path) do
    content = File.read!(path)
    {frontmatter, body_md} = split_frontmatter!(path, content)
    meta = parse_yaml!(path, frontmatter)
    slug = path |> Path.dirname() |> Path.basename()

    %Source{
      id: slug,
      jurisdiction: require_string!(path, meta, "jurisdiction"),
      body: require_string!(path, meta, "body"),
      region: require_string!(path, meta, "region"),
      portal_url: string(meta, "portal_url", nil),
      adapter: require_adapter!(path, meta),
      adapter_config: require_adapter_config!(path, meta),
      body_md: body_md,
      body_html: render_html(body_md),
      source_path: path
    }
  end

  defp split_frontmatter!(path, content) do
    case Regex.split(~r/^---\s*$\n/m, content, parts: 3) do
      ["", frontmatter, body] -> {String.trim(frontmatter), String.trim(body)}
      _ -> raise "source at #{path} is missing YAML frontmatter delimited by ---"
    end
  end

  defp parse_yaml!(path, text) do
    case YamlElixir.read_from_string(text) do
      {:ok, map} when is_map(map) ->
        map

      {:ok, other} ->
        raise "source at #{path}: frontmatter must be a YAML map, got #{inspect(other)}"

      {:error, reason} ->
        raise "source at #{path}: invalid YAML — #{inspect(reason)}"
    end
  end

  defp require_string!(path, map, key) do
    case Map.get(map, key) do
      v when is_binary(v) and v != "" ->
        v

      other ->
        raise "source at #{path}: `#{key}` expected non-empty string, got #{inspect(other)}"
    end
  end

  defp require_adapter!(path, meta) do
    case Map.get(meta, "adapter") do
      v when is_binary(v) and v != "" ->
        String.to_atom(v)

      other ->
        raise "source at #{path}: `adapter` expected non-empty string, got #{inspect(other)}"
    end
  end

  defp require_adapter_config!(path, meta) do
    case Map.get(meta, "adapter_config") do
      v when is_map(v) -> atomize_keys(v)
      other -> raise "source at #{path}: `adapter_config` expected map, got #{inspect(other)}"
    end
  end

  # YamlElixir returns string keys; adapters expect atom keys for the
  # known config fields (client, body_id, …). Keep nested maps + lists
  # as-is.
  defp atomize_keys(map) when is_map(map) do
    Map.new(map, fn {k, v} -> {String.to_atom(to_string(k)), v} end)
  end

  defp string(meta, key, default) do
    case Map.get(meta, key) do
      v when is_binary(v) and v != "" -> v
      _ -> default
    end
  end

  defp render_html(""), do: ""

  defp render_html(md) do
    case Earmark.as_html(md, compact_output: true) do
      {:ok, html, _} -> html
      {:error, html, _} -> html
    end
  end
end
