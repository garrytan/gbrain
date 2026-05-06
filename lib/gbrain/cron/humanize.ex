defmodule GBrain.Cron.Humanize do
  @moduledoc """
  Turn a 5-field cron expression into plain English a non-technical
  user can read at a glance.

      iex> GBrain.Cron.Humanize.to_english("0 9 * * 1-5")
      "Every weekday at 9:00 AM"

      iex> GBrain.Cron.Humanize.to_english("*/15 * * * *")
      "Every 15 minutes"

  Recognised patterns cover the 80% of common shapes — daily-at,
  weekday-at, weekly-on-day, hourly, every-N-minutes. Anything we
  don't recognise falls back to the raw expression so the UI can
  surface it in a `<code>` tag rather than lying about what it does.

  Pure function, no side effects. Lives outside the protocol layer
  so it can be reused by any caller (the schedule LiveView, future
  CLI tools, etc.).
  """

  @days_long %{
    0 => "Sunday",
    1 => "Monday",
    2 => "Tuesday",
    3 => "Wednesday",
    4 => "Thursday",
    5 => "Friday",
    6 => "Saturday",
    7 => "Sunday"
  }

  @doc """
  Returns either `{:ok, "human readable string"}` or `{:fallback, raw}`
  for callers who want to know whether the conversion succeeded.

  Use `to_english/1` for the simpler "just give me a string" shape.
  """
  @spec describe(String.t()) :: {:ok, String.t()} | {:fallback, String.t()}
  def describe(cron) when is_binary(cron) do
    parts =
      cron
      |> String.trim()
      |> String.split(~r/\s+/)

    case parts do
      [m, h, dom, mon, dow] -> classify(m, h, dom, mon, dow, cron)
      _ -> {:fallback, cron}
    end
  end

  @doc """
  Convenience wrapper around `describe/1` that returns the human
  string when one is available and the raw cron otherwise.
  """
  @spec to_english(String.t()) :: String.t()
  def to_english(cron) do
    case describe(cron) do
      {:ok, human} -> human
      {:fallback, raw} -> raw
    end
  end

  # Every N minutes: "*/N * * * *"
  defp classify("*/" <> n, "*", "*", "*", "*", cron) do
    case Integer.parse(n) do
      {minutes, ""} when minutes > 0 -> {:ok, "Every #{minutes} minutes"}
      _ -> {:fallback, cron}
    end
  end

  # Every minute: "* * * * *"
  defp classify("*", "*", "*", "*", "*", _cron), do: {:ok, "Every minute"}

  # Hourly at minute M: "M * * * *"
  defp classify(min, "*", "*", "*", "*", cron) do
    case Integer.parse(min) do
      {0, ""} -> {:ok, "Every hour, on the hour"}
      {m, ""} when m in 1..59 -> {:ok, "Every hour at :#{pad(m)}"}
      _ -> {:fallback, cron}
    end
  end

  # Every N hours at minute 0: "0 */N * * *"
  defp classify("0", "*/" <> n, "*", "*", "*", cron) do
    case Integer.parse(n) do
      {hours, ""} when hours > 0 -> {:ok, "Every #{hours} hours, on the hour"}
      _ -> {:fallback, cron}
    end
  end

  # Daily at H:M (any day-of-week, every day-of-month)
  defp classify(min, hour, "*", "*", "*", cron) do
    case time_str(hour, min) do
      {:ok, str} -> {:ok, "Daily at #{str}"}
      :error -> {:fallback, cron}
    end
  end

  # Weekday-only at H:M: "M H * * 1-5"
  defp classify(min, hour, "*", "*", "1-5", cron) do
    case time_str(hour, min) do
      {:ok, str} -> {:ok, "Every weekday at #{str}"}
      :error -> {:fallback, cron}
    end
  end

  # Weekend-only at H:M: "M H * * 6,0" or "M H * * 0,6"
  defp classify(min, hour, "*", "*", dow, cron) when dow in ["6,0", "0,6"] do
    case time_str(hour, min) do
      {:ok, str} -> {:ok, "Every weekend at #{str}"}
      :error -> {:fallback, cron}
    end
  end

  # Weekly on a single day at H:M: "M H * * D" where D is 0-7
  defp classify(min, hour, "*", "*", dow, cron) do
    with {day_num, ""} <- Integer.parse(dow),
         true <- day_num in 0..7,
         {:ok, time} <- time_str(hour, min) do
      {:ok, "Every #{Map.fetch!(@days_long, day_num)} at #{time}"}
    else
      _ ->
        # Multi-day list (e.g. "1,3,5") — recognise but render the raw days.
        case render_dow_list(dow) do
          {:ok, days_str} ->
            case time_str(hour, min) do
              {:ok, time} -> {:ok, "Every #{days_str} at #{time}"}
              :error -> {:fallback, cron}
            end

          :error ->
            {:fallback, cron}
        end
    end
  end

  # Anything else — keep the raw cron.
  defp classify(_, _, _, _, _, cron), do: {:fallback, cron}

  defp render_dow_list(dow) do
    parts = String.split(dow, ",")

    parsed =
      Enum.reduce_while(parts, [], fn raw, acc ->
        case Integer.parse(raw) do
          {n, ""} when n in 0..7 -> {:cont, [Map.fetch!(@days_long, n) | acc]}
          _ -> {:halt, :error}
        end
      end)

    case parsed do
      :error -> :error
      list -> {:ok, list |> Enum.reverse() |> Enum.uniq() |> join_human()}
    end
  end

  defp join_human([single]), do: single
  defp join_human([a, b]), do: "#{a} and #{b}"

  defp join_human(list) do
    {butlast, [last]} = Enum.split(list, length(list) - 1)
    Enum.join(butlast, ", ") <> ", and " <> last
  end

  defp time_str(hour, min) do
    with {h, ""} when h in 0..23 <- Integer.parse(hour),
         {m, ""} when m in 0..59 <- Integer.parse(min) do
      {:ok, format_12h(h, m)}
    else
      _ -> :error
    end
  end

  defp format_12h(0, m), do: "12:#{pad(m)} AM"
  defp format_12h(h, m) when h < 12, do: "#{h}:#{pad(m)} AM"
  defp format_12h(12, m), do: "12:#{pad(m)} PM"
  defp format_12h(h, m), do: "#{h - 12}:#{pad(m)} PM"

  defp pad(n) when n < 10, do: "0#{n}"
  defp pad(n), do: "#{n}"
end
