defmodule GBrain.Abilities.Loader do
  @moduledoc """
  Parses a `priv/abilities/<slug>/ability.md` file into the ability map used by
  `GBrain.Abilities`. Format:

      ---
      title: Keep notes on everyone you talk to
      subtitle: Never forget a name, a birthday, or what you promised someone.
      tagline: Your inbox and calendar, read between the lines.
      ornament: "❧"
      time_to_first_value: a few minutes
      required_channels:
        - gmail
        - calendar
      ---

      # Markdown body

      Anything below the second `---` is rendered as the ability's
      public-facing explainer (SEO, outcome, "try it" prompts).

  The id is derived from the folder name (`priv/abilities/<id>/ability.md`).
  One string ties filesystem, URL, and data together.

  We deliberately avoid a YAML dep: the frontmatter we need is narrow
  (scalars, quoted strings, and block sequences of strings). If the format
  outgrows this, swap in `YamlElixir` — the call sites won't change.
  """

  @doc """
  Parse an ability.md at `path`. Raises with a readable message on any
  malformed frontmatter — we want compile-time failures, not silent bugs.

  Expects the two-level layout `priv/abilities/<category>/<ability>/ability.md`.
  The immediate parent folder is the ability id; the grandparent is the
  category id.
  """
  @spec parse!(Path.t()) :: map()
  def parse!(path) do
    content = File.read!(path)
    {frontmatter, body_md} = split_frontmatter!(path, content)
    meta = parse_yaml_subset!(path, frontmatter)

    ability_dir = Path.dirname(path)
    slug = Path.basename(ability_dir)
    category_id = ability_dir |> Path.dirname() |> Path.basename()

    %{
      id: slug,
      category_id: category_id,
      title: require_string!(path, meta, "title"),
      subtitle: string(meta, "subtitle", ""),
      tagline: string(meta, "tagline", string(meta, "subtitle", "")),
      ornament: string(meta, "ornament", "✦"),
      time_to_first_value: string(meta, "time_to_first_value", ""),
      required_channels: list(meta, "required_channels", []),
      body_md: body_md,
      body_html: render_html(body_md),
      source_path: path
    }
  end

  @doc """
  Parse a category meta file at `priv/abilities/<category>.md`. Returns
  a struct-compatible map with the same frontmatter conventions as an
  ability, plus a `position` integer used for ordering on the landing.
  """
  @spec parse_category!(Path.t()) :: map()
  def parse_category!(path) do
    content = File.read!(path)
    {frontmatter, body_md} = split_frontmatter!(path, content)
    meta = parse_yaml_subset!(path, frontmatter)

    id = path |> Path.basename(".md")

    %{
      id: id,
      title: require_string!(path, meta, "title"),
      subtitle: string(meta, "subtitle", ""),
      tagline: string(meta, "tagline", string(meta, "subtitle", "")),
      ornament: string(meta, "ornament", "✦"),
      position: integer(meta, "position", 999),
      body_md: body_md,
      body_html: render_html(body_md),
      source_path: path
    }
  end

  # ---------------------------------------------------------------------
  # Frontmatter split
  # ---------------------------------------------------------------------

  defp split_frontmatter!(path, content) do
    case Regex.split(~r/^---\s*$\n/m, content, parts: 3) do
      ["", frontmatter, body] -> {String.trim(frontmatter), String.trim(body)}
      _ -> raise "ability at #{path} is missing YAML frontmatter delimited by ---"
    end
  end

  # ---------------------------------------------------------------------
  # YAML-subset parser. Handles:
  #   key: value
  #   key: "quoted value"
  #   key: [a, b, c]
  #   key:
  #     - a
  #     - b
  # ---------------------------------------------------------------------

  defp parse_yaml_subset!(path, text) do
    text
    |> String.split("\n")
    |> Enum.reduce({%{}, nil}, fn line, {acc, current_key} ->
      cond do
        String.trim(line) == "" ->
          {acc, current_key}

        String.starts_with?(line, "#") ->
          {acc, current_key}

        # Block sequence item: "  - value"
        current_key != nil and String.match?(line, ~r/^\s+-\s+/) ->
          item =
            line
            |> String.replace(~r/^\s+-\s+/, "")
            |> unquote_string()

          existing = Map.get(acc, current_key, [])
          {Map.put(acc, current_key, existing ++ [item]), current_key}

        # "key:" with empty RHS — opens a block sequence
        String.match?(line, ~r/^[a-zA-Z_][\w]*:\s*$/) ->
          key = line |> String.split(":", parts: 2) |> hd() |> String.trim()
          {Map.put(acc, key, []), key}

        # "key: value" (scalar or inline list)
        String.match?(line, ~r/^[a-zA-Z_][\w]*:\s+/) ->
          [key, rest] = String.split(line, ":", parts: 2)
          key = String.trim(key)
          value = parse_scalar_or_list(rest)
          {Map.put(acc, key, value), nil}

        true ->
          raise "ability at #{path}: couldn't parse frontmatter line: #{inspect(line)}"
      end
    end)
    |> elem(0)
  end

  defp parse_scalar_or_list(raw) do
    trimmed = String.trim(raw)

    cond do
      String.starts_with?(trimmed, "[") and String.ends_with?(trimmed, "]") ->
        trimmed
        |> String.slice(1..-2//1)
        |> String.split(",")
        |> Enum.map(&(&1 |> String.trim() |> unquote_string()))
        |> Enum.reject(&(&1 == ""))

      true ->
        unquote_string(trimmed)
    end
  end

  defp unquote_string(s) do
    cond do
      String.starts_with?(s, "\"") and String.ends_with?(s, "\"") ->
        s |> String.slice(1..-2//1)

      String.starts_with?(s, "'") and String.ends_with?(s, "'") ->
        s |> String.slice(1..-2//1)

      true ->
        s
    end
  end

  # ---------------------------------------------------------------------
  # Field extraction
  # ---------------------------------------------------------------------

  defp require_string!(path, meta, key) do
    case Map.get(meta, key) do
      nil -> raise "ability at #{path} is missing required field: #{key}"
      "" -> raise "ability at #{path} has empty required field: #{key}"
      value when is_binary(value) -> value
      other -> raise "ability at #{path}: field #{key} expected string, got #{inspect(other)}"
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

  defp list(meta, key, default) do
    case Map.get(meta, key) do
      nil -> default
      v when is_list(v) -> v
      _ -> default
    end
  end

  defp integer(meta, key, default) do
    case Map.get(meta, key) do
      nil ->
        default

      v when is_binary(v) ->
        case Integer.parse(v) do
          {n, ""} -> n
          _ -> default
        end

      _ ->
        default
    end
  end

  # ---------------------------------------------------------------------
  # Markdown → HTML (at compile time)
  # ---------------------------------------------------------------------

  defp render_html(""), do: ""

  defp render_html(md) do
    case Earmark.as_html(md, compact_output: true) do
      {:ok, html, _warnings} -> html
      {:error, html, _warnings} -> html
    end
  end
end
