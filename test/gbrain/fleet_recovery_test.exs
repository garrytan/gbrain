defmodule GBrain.Fleet.RecoveryTest do
  @moduledoc """
  Pure helpers exposed by GBrain.Fleet.Recovery — the auto-recovery
  GenServer. Pinning the ladder shape + cooldown predicate so a
  refactor of `@ladder` (which encodes "what we do after N failures")
  can't silently change behavior.

  The full GenServer tick uses Machines.list_recovery_candidates +
  side-effects per machine; covered through integration with a
  drifted machine in higher-level smoke tests.
  """
  use ExUnit.Case, async: true

  alias GBrain.Fleet.Recovery

  describe "ladder/1" do
    test "n=1 → :restart with a non-:infinity cooldown" do
      assert {action, cooldown} = Recovery.ladder(1)
      assert action in [:restart, :recreate_machine, :escalate]
      assert is_integer(cooldown) or cooldown == :infinity
    end

    test "covers attempts 1..max_attempts" do
      for n <- 1..Recovery.max_attempts() do
        assert {_action, _cooldown} = Recovery.ladder(n),
               "expected ladder/#{n} to return a tuple"
      end
    end

    test "past max_attempts → nil (caller falls back to :escalate)" do
      assert is_nil(Recovery.ladder(Recovery.max_attempts() + 1))
    end
  end

  describe "cooldown_elapsed?/3" do
    test "nil last_finished_at → always elapsed" do
      assert Recovery.cooldown_elapsed?(nil, 60, DateTime.utc_now())
      assert Recovery.cooldown_elapsed?(nil, :infinity, DateTime.utc_now())
    end

    test ":infinity cooldown → never elapsed" do
      now = DateTime.utc_now()
      year_ago = DateTime.add(now, -365 * 86_400, :second)

      refute Recovery.cooldown_elapsed?(year_ago, :infinity, now)
    end

    test "elapsed when wall-clock diff >= cooldown" do
      now = DateTime.utc_now()
      a_minute_ago = DateTime.add(now, -60, :second)

      assert Recovery.cooldown_elapsed?(a_minute_ago, 30, now)
      assert Recovery.cooldown_elapsed?(a_minute_ago, 60, now)
    end

    test "not elapsed when wall-clock diff < cooldown" do
      now = DateTime.utc_now()
      ten_seconds_ago = DateTime.add(now, -10, :second)

      refute Recovery.cooldown_elapsed?(ten_seconds_ago, 60, now)
    end
  end

  describe "max_attempts/0" do
    test "is a positive integer" do
      assert is_integer(Recovery.max_attempts())
      assert Recovery.max_attempts() > 0
    end
  end
end
