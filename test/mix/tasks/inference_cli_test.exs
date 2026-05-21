defmodule Mix.Tasks.Gbrain.Inference.CLITest do
  @moduledoc """
  Shared helpers for the inference Mix-task family. Pure
  functions; pin the arg-parsing + duration-parsing surface that
  drives every `--since` flag in the family.
  """
  use ExUnit.Case, async: false

  import ExUnit.CaptureIO

  alias Mix.Tasks.Gbrain.Inference.CLI

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "parse_id!/1" do
    test "valid integer → returns the int" do
      System.put_env("HARNESS", "42")
      assert CLI.parse_id!("HARNESS") == 42
    end

    test "missing env → Mix.raise" do
      System.delete_env("HARNESS")
      assert_raise Mix.Error, ~r/HARNESS/, fn -> CLI.parse_id!("HARNESS") end
    end

    test "non-integer → Mix.raise" do
      System.put_env("HARNESS", "abc")
      assert_raise Mix.Error, ~r/integer/, fn -> CLI.parse_id!("HARNESS") end
    end
  end

  describe "parse_flag/2" do
    test "space-separated value: --since 24h" do
      assert CLI.parse_flag(["--since", "24h"], "--since") == "24h"
    end

    test "equals-form: --since=24h" do
      assert CLI.parse_flag(["--since=24h"], "--since") == "24h"
    end

    test "flag absent → nil" do
      assert CLI.parse_flag(["--other"], "--since") == nil
      assert CLI.parse_flag([], "--since") == nil
    end
  end

  describe "parse_int!/2" do
    test "valid integer flag" do
      assert CLI.parse_int!(["--limit", "10"], "--limit") == 10
      assert CLI.parse_int!(["--limit=20"], "--limit") == 20
    end

    test "missing flag → Mix.raise" do
      assert_raise Mix.Error, ~r/--limit=<integer>/, fn ->
        CLI.parse_int!([], "--limit")
      end
    end

    test "non-integer value → Mix.raise" do
      assert_raise Mix.Error, ~r/--limit must be an integer/, fn ->
        CLI.parse_int!(["--limit", "abc"], "--limit")
      end
    end
  end

  describe "parse_string!/2" do
    test "valid string flag" do
      assert CLI.parse_string!(["--label", "test"], "--label") == "test"
    end

    test "missing flag → Mix.raise" do
      assert_raise Mix.Error, ~r/--label/, fn ->
        CLI.parse_string!([], "--label")
      end
    end
  end

  describe "parse_duration/1" do
    test "1h" do
      now = DateTime.utc_now()
      assert %DateTime{} = dt = CLI.parse_duration("1h")
      assert DateTime.diff(now, dt, :second) >= 3500
      assert DateTime.diff(now, dt, :second) <= 3700
    end

    test "24h, 7d, 30d, month → DateTime returned" do
      for d <- ["24h", "7d", "30d", "month"] do
        assert %DateTime{} = CLI.parse_duration(d), "expected #{d} to parse"
      end
    end

    test "unknown duration → Mix.raise with hints" do
      assert_raise Mix.Error, ~r/Unknown --since/, fn ->
        CLI.parse_duration("99y")
      end
    end
  end

  describe "parse_since/1" do
    test "uses month_start when no --since flag" do
      assert %DateTime{} = CLI.parse_since([])
    end

    test "honors --since 7d" do
      now = DateTime.utc_now()
      assert %DateTime{} = dt = CLI.parse_since(["--since", "7d"])
      diff_days = DateTime.diff(now, dt, :second) / 86_400
      assert diff_days >= 6.9 and diff_days <= 7.1
    end
  end

  describe "month_start/0" do
    test "returns day 1, time 00:00:00 of the current month" do
      dt = CLI.month_start()
      assert dt.day == 1
      assert dt.hour == 0
      assert dt.minute == 0
      assert dt.second == 0
    end
  end

  describe "format_cents/1" do
    test "returns dollars.cents with 2 decimals" do
      assert CLI.format_cents(0) == "0.00"
      assert CLI.format_cents(1) == "0.01"
      assert CLI.format_cents(100) == "1.00"
      assert CLI.format_cents(12_345) == "123.45"
    end
  end

  describe "format_dt/1" do
    test "returns YYYY-MM-DD HH:MM UTC" do
      dt = ~U[2026-05-20 14:30:00Z]
      assert CLI.format_dt(dt) == "2026-05-20 14:30 UTC"
    end
  end

  describe "print_summary/4" do
    test "prints headers, calls/tokens/cost, and an empty by_model block" do
      summary = %{
        calls: 5,
        input_tokens: 100,
        output_tokens: 50,
        cost_cents: 1234,
        by_model: []
      }

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          CLI.print_summary(:harness, 7, ~U[2026-05-01 00:00:00Z], summary)
        end)

      assert out =~ "harness #7"
      assert out =~ "calls"
      assert out =~ "$12.34"
      refute out =~ "by model"
    end

    test "prints the by_model block when models are present" do
      summary = %{
        calls: 10,
        input_tokens: 1000,
        output_tokens: 500,
        cost_cents: 5000,
        by_model: [
          %{model: "claude-opus-4", calls: 7, cost_cents: 4000},
          %{model: "claude-haiku-4", calls: 3, cost_cents: 1000}
        ]
      }

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          CLI.print_summary(:harness, 3, ~U[2026-05-01 00:00:00Z], summary)
        end)

      assert out =~ "by model"
      assert out =~ "claude-opus-4"
      assert out =~ "claude-haiku-4"
    end
  end
end
