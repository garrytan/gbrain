defmodule GBrain.Content.Loader do
  @moduledoc """
  Parses a `priv/content/<slug>.md` file into the page map used by
  `GBrain.Content`. Same frontmatter-and-body pattern as abilities; the id
  is derived from the file's basename.
  """

  @doc """
  Parse a content page at `path`. Raises with a readable message on any
  malformed frontmatter — we want compile-time failures, not silent bugs.
  """
  @spec parse!(Path.t()) :: map()
  def parse!(path) do
    content = File.read!(path)
    {frontmatter, body_md} = split_frontmatter!(path, content)
    meta = parse_yaml_subset!(path, frontmatter)
    slug = path |> Path.basename(".md")

    %{
      id: slug,
      title: require_string!(path, meta, "title"),
      subtitle: string(meta, "subtitle", ""),
      updated_at: string(meta, "updated_at", ""),
      body_md: body_md,
      body_html: render_html(body_md),
      source_path: path
    }
  end

  defp split_frontmatter!(path, content) do
    case Regex.split(~r/^---\s*$\n/m, content, parts: 3) do
      ["", frontmatter, body] -> {String.trim(frontmatter), String.trim(body)}
      _ -> raise "content page at #{path} is missing YAML frontmatter delimited by ---"
    end
  end

  defp parse_yaml_subset!(path, text) do
    text
    |> String.split("\n")
    |> Enum.reduce(%{}, fn line, acc ->
      cond do
        String.trim(line) == "" ->
          acc

        String.starts_with?(line, "#") ->
          acc

        String.match?(line, ~r/^[a-zA-Z_][\w]*:\s+/) ->
          [key, rest] = String.split(line, ":", parts: 2)
          Map.put(acc, String.trim(key), unquote_string(String.trim(rest)))

        true ->
          raise "content page at #{path}: couldn't parse frontmatter line: #{inspect(line)}"
      end
    end)
  end

  defp unquote_string(s) do
    cond do
      String.starts_with?(s, "\"") and String.ends_with?(s, "\"") ->
        String.slice(s, 1..-2//1)

      String.starts_with?(s, "'") and String.ends_with?(s, "'") ->
        String.slice(s, 1..-2//1)

      true ->
        s
    end
  end

  defp require_string!(path, meta, key) do
    case Map.get(meta, key) do
      nil ->
        raise "content page at #{path} is missing required field: #{key}"

      "" ->
        raise "content page at #{path} has empty required field: #{key}"

      value when is_binary(value) ->
        value

      other ->
        raise "content page at #{path}: field #{key} expected string, got #{inspect(other)}"
    end
  end

  defp string(meta, key, default) do
    case Map.get(meta, key) do
      nil -> default
      "" -> default
      v when is_binary(v) -> v
      _ -> default
    end
  end

  defp render_html(""), do: ""

  defp render_html(md) do
    case Earmark.as_html(md, compact_output: true) do
      {:ok, html, _warnings} -> html
      {:error, html, _warnings} -> html
    end
  end
end
