defmodule Mix.Tasks.Gbrain.Inference.CLI do
  @moduledoc false
  # Shared helpers for the gbrain.brain.inference.* and
  # gbrain.harness.inference.* mix-task families. Pure formatting +
  # argument parsing — no business logic. Not a Boundary — the tasks
  # that use it are top-level boundaries and reference this directly.

  use Boundary, top_level?: true, check: [in: false, out: false]

  def parse_id!(env_var) do
    case System.get_env(env_var) do
      nil ->
        Mix.raise("Pass #{env_var}=<id>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("#{env_var} must be an integer (got #{inspect(str)})")
        end
    end
  end

  def parse_since(args) do
    raw = parse_flag(args, "--since")

    cond do
      raw == nil -> month_start()
      true -> parse_duration(raw)
    end
  end

  def parse_flag(args, flag) do
    case Enum.find_index(args, &(&1 == flag)) do
      nil ->
        case Enum.find(args, &String.starts_with?(&1, flag <> "=")) do
          nil -> nil
          str -> str |> String.split("=", parts: 2) |> List.last()
        end

      idx ->
        Enum.at(args, idx + 1)
    end
  end

  def parse_int!(args, flag) do
    case parse_flag(args, flag) do
      nil ->
        Mix.raise("Pass #{flag}=<integer>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("#{flag} must be an integer (got #{inspect(str)})")
        end
    end
  end

  def parse_string!(args, flag) do
    case parse_flag(args, flag) do
      nil -> Mix.raise("Pass #{flag}=\"...\"")
      str -> str
    end
  end

  def parse_duration("24h"), do: DateTime.add(DateTime.utc_now(), -24 * 3600, :second)
  def parse_duration("1h"), do: DateTime.add(DateTime.utc_now(), -3600, :second)
  def parse_duration("7d"), do: DateTime.add(DateTime.utc_now(), -7 * 86_400, :second)
  def parse_duration("30d"), do: DateTime.add(DateTime.utc_now(), -30 * 86_400, :second)
  def parse_duration("month"), do: month_start()

  def parse_duration(other) do
    Mix.raise("Unknown --since value: #{inspect(other)}. Try: 1h, 24h, 7d, 30d, month.")
  end

  def month_start do
    now = DateTime.utc_now()
    %{now | day: 1, hour: 0, minute: 0, second: 0, microsecond: {0, 0}}
  end

  def print_summary(kind, id, since, summary) do
    Mix.shell().info(
      "\n#{IO.ANSI.bright()}#{kind} ##{id} — inference usage since #{format_dt(since)}#{IO.ANSI.reset()}"
    )

    rows = [
      {"calls", summary.calls},
      {"input tokens", summary.input_tokens},
      {"output tokens", summary.output_tokens},
      {"cost", "$" <> format_cents(summary.cost_cents)}
    ]

    Enum.each(rows, fn {k, v} ->
      Mix.shell().info("  #{String.pad_trailing(to_string(k), 16)} #{v}")
    end)

    case summary.by_model do
      [] ->
        :ok

      models ->
        Mix.shell().info("\n  #{IO.ANSI.bright()}by model#{IO.ANSI.reset()}")

        Enum.each(models, fn m ->
          Mix.shell().info(
            "    #{String.pad_trailing(m.model, 40)} #{String.pad_leading(to_string(m.calls), 6)} calls  $#{format_cents(m.cost_cents)}"
          )
        end)
    end
  end

  def format_cents(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  def format_dt(%DateTime{} = dt), do: Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")
end
