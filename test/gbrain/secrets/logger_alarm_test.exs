defmodule GBrain.Secrets.LoggerAlarmTest do
  # async: false — the alarm uses a singleton ETS table + Logger.
  use ExUnit.Case, async: false

  alias GBrain.Secrets.LoggerAlarm

  setup do
    LoggerAlarm.attach()

    # Reset the throttle table between tests so each test sees the
    # alarm's initial behavior, not whichever neighbor ran first.
    case :ets.whereis(:gbrain_secrets_alarm) do
      :undefined -> :ok
      _ -> :ets.delete_all_objects(:gbrain_secrets_alarm)
    end

    :ok
  end

  describe "log/2 — pattern detection" do
    test "no-ops when the message has no secret shape" do
      assert :ok =
               LoggerAlarm.log(
                 %{msg: {:string, "harmless log line"}, meta: %{}},
                 %{}
               )
    end

    test "no-ops on harmless gbi_ per-tenant tokens (the safe ones)" do
      assert :ok =
               LoggerAlarm.log(
                 %{msg: {:string, "stamped ANTHROPIC_API_KEY=gbi_h_AbCdEf"}, meta: %{}},
                 %{}
               )

      # No throttle entry should have been recorded.
      assert :ets.tab2list(:gbrain_secrets_alarm) == []
    end

    test "records a throttle entry when a real Anthropic key appears" do
      msg = {:string, "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890"}
      assert :ok = LoggerAlarm.log(%{msg: msg, meta: %{}}, %{})

      assert [{:anthropic, _ts}] = :ets.tab2list(:gbrain_secrets_alarm)
    end

    test "scans metadata too (e.g., inspect(reason) carrying a request struct)" do
      meta = %{
        reason: %{headers: [{"authorization", "Bearer sk-ant-api03-abcdefghijklmnopq1234567890"}]}
      }

      assert :ok = LoggerAlarm.log(%{msg: {:string, "upstream error"}, meta: meta}, %{})

      assert [{:anthropic, _}] = :ets.tab2list(:gbrain_secrets_alarm)
    end

    test "handles {:report, …} message shape" do
      msg = {:report, %{key: "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"}}
      assert :ok = LoggerAlarm.log(%{msg: msg, meta: %{}}, %{})

      assert [{:openai_project, _}] = :ets.tab2list(:gbrain_secrets_alarm)
    end

    test "handles {format, args} message shape" do
      msg = {~c"key=~s", [~c"sk-ant-api03-abcdefghijklmnopq1234567890"]}
      assert :ok = LoggerAlarm.log(%{msg: msg, meta: %{}}, %{})

      assert [{:anthropic, _}] = :ets.tab2list(:gbrain_secrets_alarm)
    end

    test "never raises, even on malformed events" do
      assert :ok = LoggerAlarm.log(%{msg: {:weird, :shape}, meta: %{}}, %{})
      assert :ok = LoggerAlarm.log(:totally_bogus, %{})
    end
  end

  describe "throttling" do
    test "second emission within the cooldown does not refresh the timestamp" do
      msg = {:string, "leak sk-ant-api03-abcdefghijklmnopq1234567890"}

      LoggerAlarm.log(%{msg: msg, meta: %{}}, %{})
      [{:anthropic, t1}] = :ets.tab2list(:gbrain_secrets_alarm)

      LoggerAlarm.log(%{msg: msg, meta: %{}}, %{})
      [{:anthropic, t2}] = :ets.tab2list(:gbrain_secrets_alarm)

      assert t1 == t2, "throttle table must not be updated on duplicate emission within cooldown"
    end

    test "different kinds get separate throttle slots" do
      LoggerAlarm.log(
        %{msg: {:string, "sk-ant-api03-abcdefghijklmnopq1234567890"}, meta: %{}},
        %{}
      )

      LoggerAlarm.log(
        %{msg: {:string, "sk-proj-abcdefghijklmnopq1234567890"}, meta: %{}},
        %{}
      )

      kinds = :ets.tab2list(:gbrain_secrets_alarm) |> Enum.map(&elem(&1, 0)) |> Enum.sort()
      assert kinds == [:anthropic, :openai_project]
    end
  end
end
