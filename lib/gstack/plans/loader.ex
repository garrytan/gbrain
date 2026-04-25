defmodule GStack.Plans.Loader do
  @moduledoc """
  Parses a `priv/plans/<slug>/plan.md` file into the plan map used by
  `GStack.Plans`. Same frontmatter pattern as abilities.

  Required frontmatter fields:
    - title
    - price_cents (integer)
    - machine_ram_gb (integer)
    - claude_tokens_monthly (integer)

  Optional:
    - tagline
  """

  @spec parse!(Path.t()) :: map()
  def parse!(path) do
    content = File.read!(path)
    {frontmatter, body_md} = split_frontmatter!(path, content)
    meta = parse_yaml_subset!(path, frontmatter)
    slug = path |> Path.dirname() |> Path.basename()
    price_cents = require_integer!(path, meta, "price_cents")

    %{
      id: slug,
      title: require_string!(path, meta, "title"),
      tagline: string(meta, "tagline", ""),
      price_cents: price_cents,
      price_dollars: price_cents |> div(100) |> Integer.to_string(),
      machine_ram_gb: require_integer!(path, meta, "machine_ram_gb"),
      claude_tokens_monthly: require_integer!(path, meta, "claude_tokens_monthly"),
      stripe_lookup_key: "plan_#{slug}_#{price_cents}",
      body_md: body_md,
      body_html: render_html(body_md),
      source_path: path
    }
  end

  defp split_frontmatter!(path, content) do
    case Regex.split(~r/^---\s*$\n/m, content, parts: 3) do
      ["", frontmatter, body] -> {String.trim(frontmatter), String.trim(body)}
      _ -> raise "plan at #{path} is missing YAML frontmatter delimited by ---"
    end
  end

  defp parse_yaml_subset!(path, text) do
    text
    |> String.split("\n")
    |> Enum.reduce({%{}, nil}, fn line, {acc, current_key} ->
      cond do
        String.trim(line) == "" ->
          {acc, current_key}

        String.starts_with?(line, "#") ->
          {acc, current_key}

        current_key != nil and String.match?(line, ~r/^\s+-\s+/) ->
          item = line |> String.replace(~r/^\s+-\s+/, "") |> unquote_string()
          existing = Map.get(acc, current_key, [])
          {Map.put(acc, current_key, existing ++ [item]), current_key}

        String.match?(line, ~r/^[a-zA-Z_][\w]*:\s*$/) ->
          key = line |> String.split(":", parts: 2) |> hd() |> String.trim()
          {Map.put(acc, key, []), key}

        String.match?(line, ~r/^[a-zA-Z_][\w]*:\s+/) ->
          [key, rest] = String.split(line, ":", parts: 2)
          key = String.trim(key)
          value = String.trim(rest) |> unquote_string()
          {Map.put(acc, key, value), nil}

        true ->
          raise "plan at #{path}: couldn't parse frontmatter line: #{inspect(line)}"
      end
    end)
    |> elem(0)
  end

  defp unquote_string(s) do
    cond do
      String.starts_with?(s, "\"") and String.ends_with?(s, "\"") -> String.slice(s, 1..-2//1)
      String.starts_with?(s, "'") and String.ends_with?(s, "'") -> String.slice(s, 1..-2//1)
      true -> s
    end
  end

  defp require_string!(path, meta, key) do
    case Map.get(meta, key) do
      nil -> raise "plan at #{path} is missing required field: #{key}"
      "" -> raise "plan at #{path} has empty required field: #{key}"
      v when is_binary(v) -> v
      other -> raise "plan at #{path}: field #{key} expected string, got #{inspect(other)}"
    end
  end

  defp require_integer!(path, meta, key) do
    case Map.get(meta, key) do
      nil ->
        raise "plan at #{path} is missing required field: #{key}"

      v when is_binary(v) ->
        case Integer.parse(v) do
          {int, ""} -> int
          _ -> raise "plan at #{path}: field #{key} expected integer, got #{inspect(v)}"
        end

      other ->
        raise "plan at #{path}: field #{key} expected integer, got #{inspect(other)}"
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
      {:ok, html, _} -> html
      {:error, html, _} -> html
    end
  end
end
