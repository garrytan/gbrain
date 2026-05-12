defmodule Sitepress.Markdown do
  @moduledoc """
  YAML-frontmatter splitter + Earmark wrapper. Same parser shape as
  `GBrain.Content.Loader` (the existing trust-pages loader); extracted
  here so any `Sitepress.Site` reuses one rendering pipeline.

  Frontmatter is a tiny YAML subset: `key: value` pairs, one per line,
  with `#` comments. No lists, no nested maps. If a content page needs
  more than that, restructure the body instead of growing this parser.
  """

  @doc """
  Split a markdown file's contents into `{frontmatter_map, body_md}`.
  Returns `{%{}, content}` if the file has no `---` delimited
  frontmatter. Raises with a readable message on malformed YAML so
  errors surface at compile time, not at runtime.
  """
  @spec parse!(Path.t(), String.t()) :: {map(), String.t()}
  def parse!(source_path, content) do
    case Regex.split(~r/^---\s*$\n/m, content, parts: 3) do
      ["", frontmatter, body] ->
        {parse_yaml_subset!(source_path, String.trim(frontmatter)), String.trim(body)}

      _ ->
        # No frontmatter — the whole file is the body.
        {%{}, String.trim(content)}
    end
  end

  @doc """
  Render markdown to safe HTML via Earmark with compact output. Empty
  in, empty out. Errors raise — these are compile-time renders, not a
  user input path.
  """
  @spec render!(String.t()) :: String.t()
  def render!(""), do: ""

  def render!(md) when is_binary(md) do
    case Earmark.as_html(md, compact_output: true) do
      {:ok, html, _warnings} -> html
      {:error, _html, errors} -> raise "Earmark render failed: #{inspect(errors)}"
    end
  end

  defp parse_yaml_subset!(path, text) do
    text
    |> String.split("\n")
    |> Enum.reduce(%{}, fn line, acc ->
      cond do
        String.trim(line) == "" ->
          acc

        String.starts_with?(String.trim(line), "#") ->
          acc

        true ->
          case String.split(line, ":", parts: 2) do
            [key, value] ->
              Map.put(acc, String.trim(key), strip_quotes(String.trim(value)))

            _ ->
              raise "malformed frontmatter line in #{path}: #{inspect(line)}"
          end
      end
    end)
  end

  defp strip_quotes(<<?", rest::binary>>) do
    String.trim_trailing(rest, "\"")
  end

  defp strip_quotes(<<?', rest::binary>>) do
    String.trim_trailing(rest, "'")
  end

  defp strip_quotes(s), do: s
end
