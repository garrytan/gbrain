defmodule GBrain.Plans.Loader do
  @moduledoc """
  Parses a `priv/plans/<slug>/plan.md` file into the plan map used by
  `GBrain.Plans`.

  ## Frontmatter shape

  Top level: marketing fields humans read.
    - `name` (required) — display title
    - `description` — short tagline (optional)

  Adapter-namespaced blocks group config by who consumes it:

    stripe:
      lookup_key: plan_explorer_30000
      price_cents: 30000

    docker:
      image: registry.fly.io/gbrain-runtime-openclaw:abc123def

    fly:
      size: shared-cpu-2x
      memory_mb: 4096
      volume_gb: 1

    inference:
      threshold_cents: 10000

  The returned plan map mirrors this structure — callers say
  `plan.stripe.lookup_key`, `plan.docker.image`, `plan.fly.size`,
  `plan.inference.threshold_cents`.
  """

  @spec parse!(Path.t()) :: map()
  def parse!(path) do
    content = File.read!(path)
    {frontmatter, body_md} = split_frontmatter!(path, content)
    meta = parse_yaml!(path, frontmatter)
    slug = path |> Path.dirname() |> Path.basename()

    stripe = require_block!(path, meta, "stripe", ~w(lookup_key price_cents))
    docker = require_block!(path, meta, "docker", ~w(image))
    fly = require_block!(path, meta, "fly", ~w(size memory_mb volume_gb))

    # The inference block is required but its required *fields* depend
    # on the BYOK flag: BYOK plans don't accumulate platform spend, so
    # threshold_cents is meaningless and omitted. Non-BYOK plans must
    # still declare it.
    inference =
      case meta["inference"] do
        nil -> raise "plan at #{path}: missing required `inference:` block"
        m when is_map(m) -> m
        other -> raise "plan at #{path}: `inference:` must be a map, got #{inspect(other)}"
      end

    bring_your_own_key = boolean(inference, "bring_your_own_key", false)

    unless bring_your_own_key do
      Map.has_key?(inference, "threshold_cents") ||
        raise "plan at #{path}: inference.threshold_cents required unless inference.bring_your_own_key is true"
    end

    price_cents = require_integer!(path, stripe, "stripe.price_cents")

    %{
      id: slug,
      name: require_string!(path, meta, "name"),
      description: string(meta, "description", ""),
      image: string(meta, "image", ""),
      stripe: %{
        lookup_key: require_string!(path, stripe, "stripe.lookup_key"),
        price_cents: price_cents,
        price_dollars: price_cents |> div(100) |> Integer.to_string()
      },
      docker: %{
        image: require_string!(path, docker, "docker.image")
      },
      fly: %{
        size: require_string!(path, fly, "fly.size"),
        memory_mb: require_integer!(path, fly, "fly.memory_mb"),
        volume_gb: require_integer!(path, fly, "fly.volume_gb")
      },
      inference: %{
        # nil when bring_your_own_key is true — the platform isn't paying, so there's
        # nothing to throttle.
        threshold_cents:
          if(bring_your_own_key,
            do: nil,
            else: require_integer!(path, inference, "inference.threshold_cents")
          ),
        bring_your_own_key: bring_your_own_key
      },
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

  defp parse_yaml!(path, text) do
    case YamlElixir.read_from_string(text) do
      {:ok, map} when is_map(map) ->
        map

      {:ok, other} ->
        raise "plan at #{path}: frontmatter must be a YAML map, got #{inspect(other)}"

      {:error, reason} ->
        raise "plan at #{path}: invalid YAML — #{inspect(reason)}"
    end
  end

  defp require_block!(path, meta, key, required_fields) do
    case Map.get(meta, key) do
      block when is_map(block) ->
        for f <- required_fields do
          if Map.get(block, f) in [nil, ""] do
            raise "plan at #{path}: missing required field #{key}.#{f}"
          end
        end

        block

      nil ->
        raise "plan at #{path}: missing required block `#{key}:`"

      other ->
        raise "plan at #{path}: `#{key}:` must be a map, got #{inspect(other)}"
    end
  end

  defp require_string!(path, map, label) do
    key = label |> String.split(".") |> List.last()

    case Map.get(map, key) do
      v when is_binary(v) and v != "" -> v
      other -> raise "plan at #{path}: #{label} expected non-empty string, got #{inspect(other)}"
    end
  end

  defp require_integer!(path, map, label) do
    key = label |> String.split(".") |> List.last()

    case Map.get(map, key) do
      v when is_integer(v) ->
        v

      v when is_binary(v) ->
        case Integer.parse(v) do
          {int, ""} -> int
          _ -> raise "plan at #{path}: #{label} expected integer, got #{inspect(v)}"
        end

      other ->
        raise "plan at #{path}: #{label} expected integer, got #{inspect(other)}"
    end
  end

  defp string(meta, key, default) do
    case Map.get(meta, key) do
      v when is_binary(v) and v != "" -> v
      _ -> default
    end
  end

  defp boolean(meta, key, default) do
    case Map.get(meta, key) do
      v when is_boolean(v) -> v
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
