defmodule GBrain.Cron.HumanizeTest do
  use ExUnit.Case, async: true

  alias GBrain.Cron.Humanize

  describe "to_english/1 — recognised patterns" do
    @cases [
      # {cron, expected human string}
      {"* * * * *", "Every minute"},
      {"*/5 * * * *", "Every 5 minutes"},
      {"*/15 * * * *", "Every 15 minutes"},
      {"0 * * * *", "Every hour, on the hour"},
      {"15 * * * *", "Every hour at :15"},
      {"45 * * * *", "Every hour at :45"},
      {"0 */6 * * *", "Every 6 hours, on the hour"},
      {"0 9 * * *", "Daily at 9:00 AM"},
      {"30 13 * * *", "Daily at 1:30 PM"},
      {"0 0 * * *", "Daily at 12:00 AM"},
      {"0 12 * * *", "Daily at 12:00 PM"},
      {"0 9 * * 1-5", "Every weekday at 9:00 AM"},
      {"30 17 * * 1-5", "Every weekday at 5:30 PM"},
      {"0 10 * * 6,0", "Every weekend at 10:00 AM"},
      {"0 10 * * 0,6", "Every weekend at 10:00 AM"},
      {"0 9 * * 1", "Every Monday at 9:00 AM"},
      {"0 9 * * 5", "Every Friday at 9:00 AM"},
      {"0 9 * * 0", "Every Sunday at 9:00 AM"},
      {"0 9 * * 7", "Every Sunday at 9:00 AM"},
      {"0 8 * * 1,3,5", "Every Monday, Wednesday, and Friday at 8:00 AM"},
      {"0 8 * * 2,4", "Every Tuesday and Thursday at 8:00 AM"}
    ]

    for {cron, expected} <- @cases do
      test "#{inspect(cron)} → #{inspect(expected)}" do
        assert Humanize.to_english(unquote(cron)) == unquote(expected)
      end
    end

    test "describe/1 returns {:ok, human} for recognised patterns" do
      assert {:ok, "Daily at 9:00 AM"} = Humanize.describe("0 9 * * *")
    end
  end

  describe "fallback — unrecognised patterns return raw cron" do
    @fallbacks [
      "5,20,35,50 * * * *",
      "0 9 1 * *",
      "0 9 1 1 *",
      "0 9 * * 1-3",
      "not a cron at all",
      "0 9 * *",
      "",
      "0 25 * * *",
      "60 0 * * *"
    ]

    for raw <- @fallbacks do
      test "#{inspect(raw)} falls back to raw" do
        assert Humanize.to_english(unquote(raw)) == unquote(raw)
      end
    end

    test "describe/1 returns {:fallback, raw} for unrecognised patterns" do
      assert {:fallback, "0 9 1 * *"} = Humanize.describe("0 9 1 * *")
    end
  end

  describe "whitespace tolerance" do
    test "extra whitespace around fields is fine" do
      assert Humanize.to_english("  0   9   *   *   *  ") == "Daily at 9:00 AM"
    end

    test "tabs are fine" do
      assert Humanize.to_english("0\t9\t*\t*\t*") == "Daily at 9:00 AM"
    end
  end
end
